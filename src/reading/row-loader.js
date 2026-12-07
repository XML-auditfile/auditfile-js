import { Location } from '../diagnostics/collector.js';
import { ColumnType } from '../definitions/manifest.js';
import { DialectAction } from '../definitions/names.js';
import { SEPARATOR } from '../internal/composite-key.js';
import { SourceError } from '../internal/streams.js';
import { END, START, TEXT, XmlEncodingError, XmlSyntaxError } from '../internal/xml-reader.js';
import { XAF } from '../validation/xaf-rules.js';
import { MappingPlan } from './mapping-plan.js';
import { AuditfileRow } from './row.js';
import { CANCELLATION_INTERVAL, ReadMode } from './read-options.js';
import { toText, tryConvert } from './value-converter.js';

const XMLNS = 'http://www.w3.org/2000/xmlns/';
const XSI = 'http://www.w3.org/2001/XMLSchema-instance';

// How a table element is read. Everything in the first document is new; the states below only occur in a later part
// of a split audit file of complete files, which repeats the header, the company and the master data.
/** A new row. */
const NEW = 0;
/** The row of an earlier part (same singleton, or same key): not handed out again; its child rows belong to that row. */
const MERGED = 1;
/** Master data repeated from an earlier part: neither the row nor its child rows are handed out. */
const HIDDEN = 2;
/** A row with a key, until the key is known: when its first child table opens, or when it closes. */
const PENDING = 3;

/** A row handed out before, that a later part can merge into: its id and the ordinals of its child rows. */
class MergeTarget {
    constructor(id, document, ordinals) {
        this.id = id;
        this.document = document;
        /** @type {Map<object, number> | null} */
        this.ordinals = ordinals;
    }
}

/** An open table element. */
class Frame {
    /** @type {Map<object, number> | null} The last ordinal per child table. */
    ordinals = null;
    state = NEW;
    /** True for the root and the single elements under it (header, company), which a later part merges into. */
    singleton = false;
    /** @type {string | null} The key value, once known. */
    key = null;

    /** @param {Frame | null} parent */
    constructor(plan, parent, part, node) {
        this.plan = plan;
        this.parent = parent;
        this.id = 0;
        this.ordinal = 1;
        this.part = part;
        /** @type {import('./mapping-plan.js').PathNode} */
        this.node = node;
        this.values = new Array(plan.table.columns.length).fill(null);
        /** Columns that occurred, also when their value was invalid. */
        this.present = new Array(plan.table.columns.length).fill(false);
        /** @type {Set<import('./mapping-plan.js').PathNode>} Groups that occurred within this row. */
        this.groups = new Set();
    }

    nextOrdinal(child) {
        this.ordinals ??= new Map();
        const next = (this.ordinals.get(child) ?? 0) + 1;
        this.ordinals.set(child, next);
        return next;
    }

    /** Continues as the row of an earlier part: same id, and child rows numbered after the ones it already has. */
    mergeInto(target) {
        this.state = MERGED;
        this.id = target.id;
        target.ordinals ??= new Map();
        this.ordinals = target.ordinals;
    }
}

/**
 * The load phase: walks the XML once and turns elements into rows using the mapping plan.
 * A row is emitted when its element closes, so all its columns are known; ids are assigned when it opens,
 * so they follow document order. Only the open elements are kept in memory.
 *
 * A split audit file of complete files (every part has its own root element, header and company) is read as one:
 * the root, the header and the company are those of the first part, and the elements of a later part are added to them.
 * A row with a key (the first key of its table) that an earlier part already had is not handed out again; a row
 * without a key under such a row is master data repeated from that part and is left out, except in XAF under
 * company/transactions, where every part adds its own transactions. Rows that are not handed out still reach the
 * observers that check each part on its own (XafRules); keys and references are checked on the rows handed out.
 */
export class RowLoader {
    #reader;
    #plan;
    #resolution;
    #options;
    #diagnostics;
    #observers;
    #validate;
    #namespace;
    #softwarePath;
    /** @type {import('./mapping-plan.js').PathNode[]} The open elements. */
    #nodes = [];
    #frames = [];
    #ready = [];
    #reported = new Set();
    #corrections = new Map();
    #nextId = 0;
    #skipDepth = null;
    #capture = null;
    #event = null;
    #checkRequired;
    /** Number of the document being read: 1, or higher in a later part of a split audit file of complete files. */
    #document = 0;
    /** True when the source has more than one part, so a later part may repeat the rows of an earlier one. */
    #merge;
    /** @type {Map<string, MergeTarget>} The root and the single elements under it, by parent id and table. */
    #singletons = new Map();
    /** @type {Map<object, { columns: number[], targets: Map<string, MergeTarget> }>} Rows with a key, per table. */
    #keys = new Map();
    /** Path under which every part adds its own rows (XAF: the transactions), or null when there is none. */
    #ownRowsPath;
    /** Ids of rows that are not handed out count down, so they never meet the ids of rows that are. */
    #hiddenId = 0;

    /** True when reading stopped on a fatal error. */
    stopped = false;

    /**
     * @param {import('../internal/xml-reader.js').XmlReader} reader
     * @param {((event: object) => void) | null} validate Feeds the XSD validator, when validating during load.
     * @param {boolean} [merge] The source has more than one part, which may be complete audit files that are read as one.
     */
    constructor(reader, schema, resolution, options, diagnostics, observers, validate, merge = false) {
        this.#reader = reader;
        this.#plan = new MappingPlan(schema);
        this.#resolution = resolution;
        this.#options = options;
        this.#diagnostics = diagnostics;
        this.#observers = observers;
        this.#validate = validate;
        this.#namespace = resolution.version.namespace;
        this.#softwarePath = `${resolution.version.rootElement}/header/softwareDesc`;
        this.#useDialect(resolution.dialect);
        // Without the XSD nobody else notices a missing required field; with it, XAF-D001 already does.
        this.#checkRequired = options.mode === ReadMode.Unverified;
        this.#merge = merge;
        this.#ownRowsPath = resolution.version.type === XAF ? `${resolution.version.rootElement}/company/transactions` : null;
        if (merge) {
            for (const table of schema.tables) {
                if (table.keys.length > 0) {
                    this.#keys.set(table, { columns: table.keys[0].columns.map((c) => table.findColumn(c).index), targets: new Map() });
                }
            }
        }
    }

    /** @returns {AsyncGenerator<AuditfileRow>} Rows in document order of their closing tags. */
    async *rows() {
        const signal = this.#options.signal;
        let events = 0;
        for (;;) {
            if (events++ % CANCELLATION_INTERVAL === 0) {
                signal?.throwIfAborted();
            }

            let event;
            try {
                event = this.#reader.poll() ?? await this.#reader.next();
            } catch (error) {
                if (error instanceof XmlSyntaxError) {
                    this.#diagnostics.add('XAF-X001', new Location(error.part, error.line, error.column, this.#currentPath), { detail: error.message });
                } else if (error instanceof XmlEncodingError) {
                    this.#diagnostics.add('XAF-X004', new Location(error.part, null, null, this.#currentPath), { encoding: error.encoding });
                } else if (error instanceof SourceError) {
                    this.#diagnostics.add('XAF-X002', new Location(null, null, null, this.#currentPath), { part: error.part, detail: error.message });
                } else {
                    throw error;
                }

                this.stopped = true;
                return;
            }

            if (event === null) {
                return;
            }

            this.#event = event;
            this.#validate?.(event);
            switch (event.kind) {
                case START:
                    this.#start(event);
                    break;
                case END:
                    this.#end(event);
                    break;
                case TEXT:
                    if (this.#capture !== null) {
                        // Beyond the maximum the value is only counted, never kept.
                        this.#capture.length += event.text.length;
                        if (this.#capture.length <= this.#options.maxValueLength) {
                            this.#capture.text += event.text;
                        }
                    }

                    break;
            }

            if (this.#ready.length > 0) {
                for (const row of this.#ready) {
                    yield row;
                }

                this.#ready.length = 0;
            }

            if (this.stopped) {
                return;
            }
        }
    }

    get #currentPath() {
        return this.#nodes.at(-1)?.path ?? null;
    }

    /** The open element, or the node above the root element before it opens. */
    get #current() {
        return this.#nodes.at(-1) ?? this.#plan.root;
    }

    get #top() {
        return this.#frames.at(-1) ?? null;
    }

    #start(event) {
        if (this.#skipDepth !== null) {
            return;
        }

        if (this.#capture !== null) {
            this.#diagnostics.add('XAF-X001', this.#here(this.#capture.path),
                { detail: `Element '${event.local}' is not allowed inside '${this.#capture.path}', which holds a value.` });
            this.stopped = true;
            return;
        }

        if (event.depth >= this.#options.maxDepth) {
            this.#diagnostics.add('XAF-X003', this.#here(this.#currentPath), { max: this.#options.maxDepth });
            this.stopped = true;
            return;
        }

        // A root element after the first: the next part of a split audit file of complete files.
        if (event.depth === 0 && ++this.#document > 1 && !isRootOf(event, this.#resolution.version)) {
            this.#diagnostics.add('XAF-V005', this.#here(null), rootMismatch(event, this.#resolution.version));
            this.stopped = true;
            return;
        }

        const node = event.ns === this.#namespace ? this.#current.children.get(event.local) : undefined;
        if (node === undefined) {
            this.#skip(this.#current.childPath(event.local), event);
            return;
        }

        const owner = this.#top;
        if (node.table !== null) {
            this.#startTable(node, node.table, event);
        } else if (node.column !== null && owner !== null && owner.plan === node.column.table) {
            this.#capture = { frame: owner, column: node.column.column, path: node.path, text: '', length: 0, emit: false };
        } else if (node.isGroup) {
            if (owner !== null) {
                owner.groups.add(node);
                this.#readAttributes(node, owner, event);
            }

            this.#nodes.push(node);
        } else {
            this.#skip(node.path, event);
        }
    }

    #startTable(node, table, event) {
        const parent = this.#top;
        if (parent?.state === PENDING) {
            this.#resolve(parent);
        }

        const frame = new Frame(table, parent, event.part, node);
        this.#place(frame);
        this.#readAttributes(node, frame, event);
        if (table.isValueTable) {
            this.#capture = { frame, column: table.table.columns[0], path: node.path, text: '', length: 0, emit: true };
            return;
        }

        this.#frames.push(frame);
        this.#nodes.push(node);
    }

    #end(event) {
        if (this.#skipDepth !== null) {
            if (event.depth === this.#skipDepth) {
                this.#skipDepth = null;
            }

            return;
        }

        if (this.#capture !== null) {
            const { frame, column, path, text, length, emit } = this.#capture;
            this.#capture = null;
            if (length > this.#options.maxValueLength) {
                frame.present[column.index] = true;
                this.#diagnostics.add('XAF-S008', this.#here(path),
                    { table: frame.plan.table.name, column: column.name, length, max: this.#options.maxValueLength });
            } else {
                this.#setValue(frame, column, text, path);
            }
            if (emit) {
                this.#emit(frame);
            }

            return;
        }

        const node = this.#nodes.pop();
        if (node !== undefined && this.#top?.node === node) {
            this.#emit(this.#frames.pop());
        }
    }

    #skip(path, event) {
        const key = `S003:${path}`;
        if (!this.#reported.has(key)) {
            this.#reported.add(key);
            this.#diagnostics.add('XAF-S003', this.#here(path), { path });
        }

        this.#skipDepth = event.depth;
    }

    #readAttributes(element, frame, event) {
        for (const attribute of event.attributes) {
            if (attribute.ns === XMLNS || attribute.ns === XSI || attribute.local === 'xmlns' || attribute.prefix === 'xmlns') {
                continue;
            }

            const target = element.attributes.get(attribute.local);
            if (target?.column != null && target.column.table === frame.plan) {
                this.#setValue(frame, target.column.column, attribute.value, target.path);
            }
        }
    }

    #setValue(frame, column, raw, path) {
        const corrections = this.#corrections.get(path);
        if (corrections !== undefined) {
            raw = this.#correct(raw, corrections, column, path);
        }

        const { ok, value } = tryConvert(raw, column.type);
        if (ok) {
            frame.values[column.index] = value;
        } else {
            this.#diagnostics.add('XAF-S004', this.#here(path), { value: raw, column: `${frame.plan.table.name}.${column.name}`, type: column.type });
        }

        frame.present[column.index] = true;
        if (path === this.#softwarePath && typeof value === 'string' && this.#resolution.useSoftware(value, this.#options.applyDialects)) {
            this.#useDialect(this.#resolution.dialect);
        }
    }

    #correct(raw, corrections, column, path) {
        for (const correction of corrections) {
            let corrected = raw;
            if (correction.action === DialectAction.DecimalComma && raw.includes(',') && !raw.includes('.')) {
                corrected = raw.replaceAll(',', '.');
            } else if (correction.action === DialectAction.DateFromDateTime && column.type === ColumnType.Date && raw.trim().length > 10) {
                corrected = raw.trim().slice(0, 10);
            }

            const key = `${correction.code}:${path}`;
            if (corrected !== raw && !this.#reported.has(key)) {
                this.#reported.add(key);
                this.#diagnostics.add(correction.code, this.#here(path), { path });
            }

            raw = corrected;
        }

        return raw;
    }

    #useDialect(dialect) {
        this.#corrections = new Map();
        for (const correction of dialect?.corrections ?? []) {
            if (correction.action === DialectAction.ReplaceNamespace) {
                continue;
            }

            for (const path of correction.paths) {
                const list = this.#corrections.get(path) ?? [];
                list.push(correction);
                this.#corrections.set(path, list);
            }
        }
    }

    /**
     * XAF-S006 for each required column the row lacks. minOccurs is relative to the column's XML parent:
     * a column inside an optional group is only required when that group occurs.
     */
    #checkRequiredColumns(frame) {
        for (const { column, group } of frame.plan.required) {
            if (!frame.present[column.index] && (group === null || frame.groups.has(group))) {
                this.#diagnostics.add('XAF-S006', this.#here(frame.node.path), { column: column.name, table: frame.plan.table.name });
            }
        }
    }

    /** Decides how a table element that just opened is read, and numbers it when that is already known. */
    #place(frame) {
        const parent = frame.parent;
        const table = frame.plan.table;
        frame.singleton = this.#merge && table.maxOccurs === 1 && (parent === null || parent.singleton);
        if (this.#document > 1) {
            if (parent?.state === HIDDEN) {
                frame.state = HIDDEN;
            } else if (frame.singleton) {
                const target = this.#singletons.get(singletonKey(parent, table));
                if (target !== undefined) {
                    frame.mergeInto(target);
                    return;
                }
            } else if (this.#keys.has(table)) {
                // Numbered once the key is known: a row that an earlier part already had keeps that row's id.
                frame.state = PENDING;
                return;
            } else if (parent?.state === MERGED && !this.#addsOwnRows(table)) {
                frame.state = HIDDEN;
            }
        }

        if (frame.state === HIDDEN) {
            frame.id = --this.#hiddenId;
            return;
        }

        this.#number(frame);
        if (frame.singleton) {
            frame.ordinals = new Map();
            this.#singletons.set(singletonKey(parent, table), new MergeTarget(frame.id, this.#document, frame.ordinals));
        }
    }

    #number(frame) {
        frame.state = NEW;
        frame.id = ++this.#nextId;
        frame.ordinal = frame.parent?.nextOrdinal(frame.plan) ?? 1;
    }

    /** A row with a key in a later part: the row of an earlier part with the same key, or a new row. */
    #resolve(frame) {
        const keys = this.#keys.get(frame.plan.table);
        frame.key = keyOf(frame.values, keys.columns);
        const target = frame.key === null ? undefined : keys.targets.get(frame.key);
        if (target !== undefined && target.document < this.#document) {
            frame.mergeInto(target);
        } else {
            this.#number(frame);
        }
    }

    /** True when every part adds its own rows to this table, so a part never repeats those of another. */
    #addsOwnRows(table) {
        const path = this.#ownRowsPath;
        return path === null || table.path === path || table.path.startsWith(`${path}/`);
    }

    /** Remembers a row with a key, so a later part that repeats it merges into it. */
    #remember(frame) {
        const keys = this.#keys.get(frame.plan.table);
        if (keys === undefined) {
            return;
        }

        frame.key ??= keyOf(frame.values, keys.columns);
        if (frame.key !== null && !keys.targets.has(frame.key)) {
            keys.targets.set(frame.key, new MergeTarget(frame.id, this.#document, frame.ordinals));
        }
    }

    #emit(frame) {
        if (frame.state === PENDING) {
            this.#resolve(frame);
        }

        if (this.#checkRequired) {
            this.#checkRequiredColumns(frame);
        }

        const row = new AuditfileRow(frame.plan.table, frame.id, frame.parent?.id ?? null, frame.ordinal, frame.part, frame.values);
        if (frame.state !== NEW) {
            // A repeated header or company, or repeated master data: checked with its own part, not handed out again.
            for (const observer of this.#observers) {
                if (observer.checksEachPart) {
                    observer.onRow(row);
                }
            }

            return;
        }

        for (const observer of this.#observers) {
            observer.onRow(row);
        }

        if (this.#merge) {
            this.#remember(frame);
        }

        this.#ready.push(row);
    }

    #here(path) {
        const event = this.#event;
        return new Location(event?.part ?? null, event?.line ?? null, event?.column ?? null, path);
    }
}

function singletonKey(parent, table) {
    return `${parent?.id ?? ''}/${table.name}`;
}

/** The key of a row as one string, or null when a key column has no value. */
function keyOf(values, columns) {
    const parts = [];
    for (const column of columns) {
        const value = values[column];
        if (value === null || value === undefined) {
            return null;
        }

        parts.push(toText(value));
    }

    return parts.join(SEPARATOR);
}

/** True when a root element is that of the version, as the root element of every part must be. */
export function isRootOf(event, version) {
    return event.ns === version.namespace && event.local === version.rootElement;
}

/** The arguments of XAF-V005 for the root element of a later part; with the namespace when that is what differs. */
export function rootMismatch(event, version) {
    return event.local === version.rootElement
        ? { element: `{${event.ns}}${event.local}`, expected: `{${version.namespace}}${version.rootElement}` }
        : { element: event.local, expected: version.rootElement };
}
