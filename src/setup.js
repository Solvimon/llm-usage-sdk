// Keep a custom meter in step with the events the SDK sends: create the meter, create or attach a property or value
// it is missing, and add a new value to an ENUM property's list. Reacts to Solvimon's ingest errors, so the normal path
// costs no extra calls. Never touches the managed meter, or a property or value it uses.
//
// The API, as checked on the test API (2026-12-19):
//   GET  /meters/<reference>, /meter-properties/<reference>, /meter-values/<reference>  (404 when missing)
//   POST /meters, /meter-properties, /meter-values                                     (status ACTIVE works at once)
//   PATCH /meters/<reference> {meter_properties | meter_values: [{id, required}]}       (the whole list)
//   PATCH /meter-properties/<reference> {type: "ENUM", enum_values: [...]}             (add only; type is required)
//   An ENUM can't be created empty, and a new list value is accepted by ingest about 1 s after it is added.
import { FIELD_TYPES, MANAGED, PROTECTED, fieldOf } from "./meter.js";

/**
 * What an ingest error says is missing from a meter, or undefined:
 * {kind: "meter", meter} | {kind: "property"|"value", reference, meter} | {kind: "enum", reference, value, meter}.
 * meter is the reference of the meter the refused event goes to: the sender picks the keeper for it, if any.
 */
export function meterProblem(status, err, chunk) {
  if (status === 404 && err.resource_type === "METER" && err.resource_id) return { kind: "meter", meter: err.resource_id };
  const field = err.field || "";
  const missing = /not found|not associated/i.test(err.message || "");
  let m = /^meter_datas\.(\d+)\.\.meter_properties\.(\d+)\.reference$/.exec(field);
  if (m && missing) {
    const reference = chunk[m[1]]?.meter_properties?.[m[2]]?.reference;
    return reference ? { kind: "property", reference, meter: chunk[m[1]].meter_reference } : undefined;
  }
  m = /^meter_datas\.(\d+)\.\.meter_values\.(\d+)$/.exec(field);
  if (m && missing) {
    const reference = chunk[m[1]]?.meter_values?.[m[2]]?.reference;
    return reference ? { kind: "value", reference, meter: chunk[m[1]].meter_reference } : undefined;
  }
  m = /^meter_datas\.(\d+)\.\.meter_properties\.(\d+)\.value$/.exec(field);
  if (m) {
    const p = chunk[m[1]]?.meter_properties?.[m[2]];
    return p?.reference ? { kind: "enum", reference: p.reference, value: p.value, meter: chunk[m[1]].meter_reference } : undefined;
  }
  return undefined;
}

/** Does this event carry what the problem is about? Used to drop all such events together. */
export function hasProblem(event, problem) {
  if (problem.meter && event.meter_reference !== problem.meter) return false;
  if (problem.kind === "property") return event.meter_properties?.some((p) => p.reference === problem.reference);
  if (problem.kind === "value") return event.meter_values?.some((v) => v.reference === problem.reference);
  if (problem.kind === "enum") return event.meter_properties?.some((p) => p.reference === problem.reference && p.value === problem.value);
  return true;
}

const PATHS = { property: "meter-properties", value: "meter-values" };
const LISTS = { property: "meter_properties", value: "meter_values" };
const human = (reference) => reference.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());
const distinct = (xs) => [...new Set(xs)];

export class MeterKeeper {
  /**
   * @param meter  a resolved custom meter (resolveMeter)
   * @param call   async (method, path, body) => {status, json, text}
   * @param report (Error) => void, for changes that failed
   * @param notice (string) => void, for changes made
   */
  constructor(meter, call, report, notice) {
    Object.assign(this, { meter, call, report, notice });
    this.once = new Map(); // "meter", "property:<ref>", "value:<ref>" -> Promise<boolean>
    this.managedIds = null; // Promise<Set> of the ids the managed meter uses
  }

  /** Fix what the problem says is missing. Resolves true when the events can be sent again. */
  fix(problem, chunk) {
    const { meter } = this;
    chunk = chunk.filter((e) => e.meter_reference === meter.reference); // seed and extend from this meter's events only
    if (problem.kind === "enum") return meter.autoEnum ? this.#addValues(problem.reference, chunk) : Promise.resolve(false);
    if (!meter.setup) return Promise.resolve(false);
    const key = problem.kind === "meter" ? "meter" : `${problem.kind}:${problem.reference}`;
    if (!this.once.has(key)) {
      this.once.set(key, problem.kind === "meter" ? this.#createMeter(chunk) : this.#attach(problem.kind, problem.reference, chunk));
    }
    return this.once.get(key);
  }

  async #api(method, path, body) {
    const res = await this.call(method, path, body);
    if (res.status >= 300 && res.status !== 404) {
      throw new Error(`${method} /${path}: ${res.status} ${String(res.text).replace(/\s+/g, " ").slice(0, 200)}`);
    }
    return res;
  }

  async #isManaged(kind, reference, id) {
    if (PROTECTED.has(reference)) return true;
    if (!this.managedIds) {
      this.managedIds = this.call("GET", `meters/${MANAGED.reference}`).then((r) => new Set(r.status === 200
        ? [...(r.json.meter_properties || []), ...(r.json.meter_values || [])].map((x) => x.id) : []), () => new Set());
    }
    return (await this.managedIds).has(id);
  }

  // The id of a property or value, created when the platform doesn't have it (seeded with the chunk's values).
  async #ensure(kind, reference, chunk) {
    const got = await this.#api("GET", `${PATHS[kind]}/${encodeURIComponent(reference)}`);
    if (got.status === 200) return got.json.id;
    if (PROTECTED.has(reference)) throw new Error(`${reference} belongs to the managed meter; the SDK doesn't create it`);
    const field = fieldOf(this.meter, reference);
    const seen = chunk.flatMap((e) => kind === "property"
      ? (e.meter_properties || []).filter((p) => p.reference === reference)
      : (e.meter_values || []).filter((v) => v.reference === reference));
    const type = FIELD_TYPES[field] ?? (kind === "property" ? "STRING" : seen.some((v) => v.amount) ? "AMOUNT" : "NUMBER");
    const body = { reference, name: human(reference), type, status: "ACTIVE" };
    if (type === "ENUM") body.enum_values = distinct(seen.map((p) => p.value));
    const made = await this.#api("POST", PATHS[kind], body);
    if (made.status === 404) throw new Error(`POST /${PATHS[kind]}: 404`);
    this.notice(`created meter ${kind} ${reference} (${type})`);
    return made.json.id;
  }

  async #createMeter(chunk) {
    try {
      const { reference } = this.meter;
      const props = distinct(chunk.flatMap((e) => (e.meter_properties || []).map((p) => p.reference)));
      const vals = distinct(chunk.flatMap((e) => (e.meter_values || []).map((v) => v.reference)));
      const body = {
        reference, name: human(reference), status: "ACTIVE",
        meter_properties: await Promise.all(props.map(async (r) => ({ id: await this.#ensure("property", r, chunk), required: false }))),
        meter_values: await Promise.all(vals.map(async (r) => ({ id: await this.#ensure("value", r, chunk), required: false }))),
      };
      const res = await this.call("POST", "meters", body);
      if (res.status < 300) {
        this.notice(`created meter ${reference} with ${props.length} properties and ${vals.length} values`);
        return true;
      }
      if (res.status === 400 && res.json?.field === "reference") return true; // created meanwhile by another process
      throw new Error(`POST /meters: ${res.status} ${String(res.text).replace(/\s+/g, " ").slice(0, 200)}`);
    } catch (e) {
      this.report(new Error(`Solvimon could not create meter ${this.meter.reference}: ${e.message}`));
      return false;
    }
  }

  async #attach(kind, reference, chunk) {
    try {
      const id = await this.#ensure(kind, reference, chunk);
      const m = await this.#api("GET", `meters/${encodeURIComponent(this.meter.reference)}`);
      if (m.status === 404) return false; // the meter itself is missing: that error comes first
      const list = m.json[LISTS[kind]] || [];
      if (list.some((x) => x.id === id)) return true;
      await this.#api("PATCH", `meters/${encodeURIComponent(this.meter.reference)}`,
        { [LISTS[kind]]: [...list.map((x) => ({ id: x.id, required: x.required })), { id, required: false }] });
      this.notice(`added meter ${kind} ${reference} to meter ${this.meter.reference}`);
      return true;
    } catch (e) {
      this.report(new Error(`Solvimon could not add ${kind} ${reference} to meter ${this.meter.reference}: ${e.message}`));
      return false;
    }
  }

  // Add every value of this property in the chunk that its list doesn't have yet, in one update.
  async #addValues(reference, chunk) {
    try {
      const got = await this.#api("GET", `meter-properties/${encodeURIComponent(reference)}`);
      if (got.status !== 200 || got.json.type !== "ENUM") return false;
      if (await this.#isManaged("property", reference, got.json.id)) {
        this.report(new Error(`Solvimon: ${reference} belongs to the managed meter; the SDK doesn't add values to it`));
        return false;
      }
      const have = new Set(got.json.enum_values || []);
      const values = distinct(chunk.flatMap((e) => (e.meter_properties || [])
        .filter((p) => p.reference === reference && !have.has(p.value)).map((p) => p.value)));
      if (values.length) {
        await this.#api("PATCH", `meter-properties/${encodeURIComponent(reference)}`, { type: "ENUM", enum_values: [...have, ...values] });
        this.notice(`added ${values.join(", ")} to the list of ${reference}`);
      }
      return true;
    } catch (e) {
      this.report(new Error(`Solvimon could not add to the list of ${reference}: ${e.message}`));
      return false;
    }
  }
}
