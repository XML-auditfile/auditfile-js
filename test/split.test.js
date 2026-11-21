import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Auditfile, AuditfileSource, MemorySink, ReadMode } from '../src/index.js';
import { toText } from '../src/reading/value-converter.js';
import { bytes, sample, sampleText, source } from './test-files.js';

// A split audit file of complete files: every part is a valid audit file of its own, with the header, the company and
// the master data repeated, and its own share of the transactions with the counts and totals of that share.

const TAIL = '    </transactions>\n  </company>\n</auditfile>\n';

/** Line count and debit and credit totals of the transaction lines in a piece of XML. */
function totals(xml) {
    let count = 0;
    let debit = 0;
    let credit = 0;
    for (const [, line] of xml.matchAll(/<trLine>([\s\S]*?)<\/trLine>/g)) {
        count++;
        const cents = Math.round(Number(/<amnt>([^<]*)<\/amnt>/.exec(line)[1]) * 100);
        if (/<amntTp>D<\/amntTp>/.test(line)) {
            debit += cents;
        } else {
            credit += cents;
        }
    }

    const amount = (cents) => (cents / 100).toFixed(2);
    return `      <linesCount>${count}</linesCount>\n      <totalDebit>${amount(debit)}</totalDebit>\n      <totalCredit>${amount(credit)}</totalCredit>\n`;
}

/**
 * The sample as two complete files: the first has the first transaction of journal V, the second repeats the header,
 * the company and all master data (opening balance included) and has the rest: journal V again with its second
 * transaction, journal M and the subledgers. Read as one, they are the sample.
 */
function completeParts(text = sampleText, { secondCounts = null, secondMasterData = (xml) => xml } = {}) {
    const masterData = text.indexOf('    <customersSuppliers>');
    const transactions = text.indexOf('    <transactions>');
    const journal = text.indexOf('      <journal>');
    const firstTransaction = text.indexOf('        <transaction>', journal);
    const secondTransaction = text.indexOf('        <transaction>', text.indexOf('</transaction>', firstTransaction));
    const end = text.indexOf('    </transactions>');

    const start = text.slice(0, masterData);
    const master = text.slice(masterData, transactions);
    const journalHead = text.slice(journal, firstTransaction);
    const first = `${journalHead}${text.slice(firstTransaction, secondTransaction)}      </journal>\n`;
    const second = `${journalHead}${text.slice(secondTransaction, end)}`;

    return [
        `${start}${master}    <transactions>\n${totals(first)}${first}${TAIL}`,
        `${start}${secondMasterData(master)}    <transactions>\n${secondCounts ?? totals(second)}${second}${TAIL}`,
    ];
}

function fromParts([first, second]) {
    const a = bytes(first);
    const b = bytes(second);
    return AuditfileSource.fromFactories(['split.xaf', () => a], ['split-2.xaf', () => b]);
}

/** Every row by its place in the tree (table and ordinal from the root down), with its values: independent of ids. */
function tree(sink, tables) {
    const byId = new Map();
    for (const table of tables) {
        for (const row of sink.rows(table)) {
            byId.set(row.id, row);
        }
    }

    const places = new Map();
    const placeOf = (row) => {
        let place = places.get(row.id);
        if (place === undefined) {
            const parent = row.parentId === null ? '' : placeOf(byId.get(row.parentId));
            place = `${parent}/${row.table.name}#${row.ordinal}`;
            places.set(row.id, place);
        }

        return place;
    };

    return new Map([...byId.values()].map((row) => [placeOf(row), row.values.map(toText)]));
}

const codes = (report) => report.diagnostics.map((d) => d.code).sort();

test('a split audit file of complete files reads as the whole file', async () => {
    const whole = new MemorySink();
    const split = new MemorySink();
    const wholeReport = await Auditfile.read(source(sample), whole);
    const report = await Auditfile.read(fromParts(completeParts()), split);

    assert.equal(report.loaded, true);
    assert.equal(report.parts.length, 2);
    assert.deepEqual(codes(report), codes(wholeReport));
    assert.deepEqual([...report.rowCounts].sort(), [...wholeReport.rowCounts].sort());

    // The header and the company are those of the first part, with its counts and totals.
    const tables = [...wholeReport.rowCounts.keys()];
    const expected = tree(whole, tables);
    const actual = tree(split, tables);
    const company = [...expected.keys()].find((place) => place.endsWith('/company#1'));
    const totalsOfFirst = ['transactions_lines_count', 'transactions_total_debit', 'transactions_total_credit']
        .map((name) => split.rows('company')[0].table.findColumn(name).index);
    for (const index of totalsOfFirst) {
        expected.get(company)[index] = actual.get(company)[index];
    }

    assert.deepEqual(actual, expected);
    assert.equal(split.rows('company')[0].getInteger('transactions_lines_count'), 3);
    assert.deepEqual(split.rows('transaction').map((r) => r.part), [1, 2, 2]);
});

test('each part of a split audit file of complete files is checked against its own counts and totals', async () => {
    const parts = completeParts(sampleText, { secondCounts: '      <linesCount>5</linesCount>\n      <totalDebit>0.00</totalDebit>\n      <totalCredit>0.00</totalCredit>\n' });

    const report = await Auditfile.validate(fromParts(parts));

    const found = report.diagnostics.filter((d) => d.code === 'XAF-R002');
    assert.deepEqual(found.map((d) => d.part), [2, 2, 2]);
    assert.match(found[0].message, /is 5, maar de regels geven 4/);
});

test('master data that only a later part has is added; repeated master data is not', async () => {
    const newCustomer = '      <customerSupplier>\n        <custSupID>D9999</custSupID>\n        <custSupName>Nieuwe klant</custSupName>\n      </customerSupplier>\n';
    const parts = completeParts(sampleText, { secondMasterData: (xml) => xml.replace('    </customersSuppliers>', `${newCustomer}    </customersSuppliers>`) });
    const whole = new MemorySink();
    const split = new MemorySink();
    await Auditfile.read(source(sample), whole);

    const report = await Auditfile.read(fromParts(parts), split);

    // The sample refers to the unknown customer D9999 (XAF-R003); the second part has it.
    assert.deepEqual(codes(report), ['XAF-R001']);
    const customers = split.rows('customers_suppliers_customer_supplier');
    assert.equal(customers.length, whole.rows('customers_suppliers_customer_supplier').length + 1);
    assert.equal(customers.at(-1).get('cust_sup_id'), 'D9999');
    assert.equal(customers.at(-1).part, 2);
    assert.equal(split.rows('ledger_account').length, whole.rows('ledger_account').length);
    assert.equal(split.rows('ob_line').length, whole.rows('ob_line').length);
    assert.equal(split.rows('customers_suppliers_customer_supplier_street_address').length,
        whole.rows('customers_suppliers_customer_supplier_street_address').length);
});

test('complete parts read from single-use streams are validated during loading', async () => {
    const [first, second] = completeParts();
    const whole = await Auditfile.validate(source(sample));

    const report = await Auditfile.read(AuditfileSource.fromStreams(['split.xaf', bytes(first)], ['split-2.xaf', bytes(second)]), new MemorySink());

    // No XSD findings: every part is valid by itself. The findings of the sample are errors, so the verified load is aborted.
    assert.deepEqual(codes(report), [...codes(whole), 'XAF-S005'].sort());
    assert.deepEqual([...report.rowCounts].sort(), [...whole.rowCounts].sort());
});

test('the scan of complete parts has no row counts in advance', async () => {
    const report = await Auditfile.scan(fromParts(completeParts()));

    assert.equal(report.schema.hasRowCounts, false);
    assert.equal(report.rowCounts.size, 0);
    assert.equal(report.parts.length, 2);
    assert.equal(report.diagnostics.length, 0);
});

test('a complete part that is not valid by itself stops a verified read', async () => {
    const [first, second] = completeParts();

    const invalid = second.replace(/<companyName>[^<]*<\/companyName>/, '');

    const report = await Auditfile.read(fromParts([first, invalid]), new MemorySink());

    assert.equal(report.loaded, false);
    assert.deepEqual(report.diagnostics.map((d) => [d.code, d.part]), [['XAF-D001', 2]]);
    // Line numbers continue over the parts, as for continuation parts: the second part starts on the last line of the first.
    const line = invalid.slice(0, invalid.indexOf('<taxRegistrationCountry>')).split('\n').length;
    assert.equal(report.diagnostics[0].line, first.split('\n').length - 1 + line);
});

test('a later part with another root element or namespace is refused', async () => {
    const [first, second] = completeParts();
    const other = second.replace('xmlns="http://www.auditfiles.nl/XAF/3.2"', 'xmlns="http://www.auditfiles.nl/XAF/4.0"');

    for (const mode of [ReadMode.Verified, ReadMode.Unverified]) {
        const report = await Auditfile.read(fromParts([first, other]), new MemorySink(), { mode });

        assert.equal(report.loaded, false);
        const found = report.diagnostics.find((d) => d.code === 'XAF-V005');
        assert.equal(found.part, 2);
        assert.match(found.message, /\{http:\/\/www\.auditfiles\.nl\/XAF\/4\.0\}auditfile/);
    }

    const continuation = await Auditfile.read(fromParts([first, '<!-- Vervolgbestand 2 van 2 -->\n<transaction/>\n']), new MemorySink(), { mode: ReadMode.Unverified });
    assert.ok(continuation.diagnostics.some((d) => d.code === 'XAF-V005' && d.part === 2));
});

test('a later part that starts with its root element is read', async () => {
    // Without an XML declaration the root element starts on the last line of the part before, which ends with a line break.
    const [first, second] = completeParts();
    const whole = await Auditfile.validate(source(sample));

    const report = await Auditfile.validate(fromParts([first, second.slice(second.indexOf('<auditfile'))]));

    assert.deepEqual(codes(report), codes(whole));
    assert.deepEqual([...report.rowCounts].sort(), [...whole.rowCounts].sort());
});

test('text outside the root element of a part is refused', async () => {
    const [first, second] = completeParts();

    const report = await Auditfile.read(fromParts([first, `Vervolg\n${second}`]), new MemorySink(), { mode: ReadMode.Unverified });

    assert.equal(report.loaded, false);
    assert.deepEqual([report.diagnostics[0].code, report.diagnostics[0].part], ['XAF-X001', 2]);
});

test('two root elements in one part are still refused', async () => {
    const [first, second] = completeParts();
    const data = bytes(first + second.replace(/^<\?xml[^>]*\?>/, ''));

    const report = await Auditfile.read(AuditfileSource.fromFactory(() => data, 'two.xaf'), new MemorySink(), { mode: ReadMode.Unverified });

    assert.equal(report.loaded, false);
    assert.equal(report.diagnostics[0].code, 'XAF-X001');
    assert.match(report.diagnostics[0].message, /only one root/);
});
