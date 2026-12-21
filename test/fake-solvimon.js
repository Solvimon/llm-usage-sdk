// A fake Solvimon with meters, properties and values. Its errors are the real API's (test API, 2026-12-19).
export function fakeSolvimon({ lag = 0 } = {}) {
  let n = 0;
  const id = (p) => `${p}_${++n}`;
  const props = new Map(); // reference -> {id, reference, type, enum_values, pending: Map(value -> refusals left)}
  const vals = new Map();
  const meters = new Map(); // reference -> {id, reference, meter_properties: [{id, required}], meter_values}
  const calls = [];
  const stored = [];
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  const byId = (map, i) => [...map.values()].find((x) => x.id === i);
  const addProp = (p) => { props.set(p.reference, { lagLeft: 0, ...p }); return props.get(p.reference); };

  const fn = async (url, init = {}) => {
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    const path = url.split("/v1/")[1];
    calls.push({ method, path, body });
    const [kind, ref] = path.split("/").map(decodeURIComponent);
    if (kind === "events") {
      for (const [i, e] of body.meter_datas.entries()) {
        const m = meters.get(e.meter_reference);
        if (!m) return json(404, { type: "INVALID_REQUEST", code: "RESOURCE_NOT_FOUND", message: "The requested resource was not found", resource_id: e.meter_reference, resource_type: "METER" });
        for (const [j, p] of e.meter_properties.entries()) {
          const prop = props.get(p.reference);
          if (!prop || !m.meter_properties.some((x) => x.id === prop.id)) {
            return json(400, { type: "INVALID_REQUEST", code: "INVALID_FIELD", field: `meter_datas.${i}..meter_properties.${j}.reference`,
              message: prop ? `Meter Property ${p.reference} not associated with the given meter` : `Meter Property ${p.reference} not found` });
          }
          // A list change reaches ingest a while later: refused lagLeft more times.
          if (prop.type === "ENUM" && (!prop.enum_values.includes(p.value) || prop.lagLeft > 0)) {
            if (prop.lagLeft > 0) prop.lagLeft--;
            return json(400, { type: "INVALID_REQUEST", code: "INVALID_FIELD", field: `meter_datas.${i}..meter_properties.${j}.value`,
              message: `provided value (${p.value}) is not in the list of possible ENUMs defined in the meter property. Choose from the following ENUMs: ${prop.enum_values.join(", ")}` });
          }
        }
        for (const [j, v] of e.meter_values.entries()) {
          const val = vals.get(v.reference);
          if (!val || !m.meter_values.some((x) => x.id === val.id)) {
            return json(400, { type: "INVALID_REQUEST", code: "INVALID_FIELD", field: `meter_datas.${i}..meter_values.${j}`,
              message: val ? `Meter Value ${v.reference} not associated with the given meter` : `Meter Value ${v.reference} not found` });
          }
        }
      }
      stored.push(...body.meter_datas);
      return json(201, { meter_datas: body.meter_datas });
    }
    const store = kind === "meters" ? meters : kind === "meter-properties" ? props : vals;
    if (method === "GET") return store.has(ref) ? json(200, store.get(ref)) : json(404, { code: "RESOURCE_NOT_FOUND" });
    if (method === "POST") {
      if (store.has(body.reference)) return json(400, { type: "INVALID_REQUEST", code: "INVALID_FIELD", field: "reference", message: "reference already in use" });
      if (body.type === "ENUM" && !body.enum_values?.length) return json(400, { field: "enum_values", message: "empty collection provided, but a value is required" });
      const made = { id: id(kind), ...body };
      if (kind === "meter-properties") addProp(made); else store.set(body.reference, made);
      return json(201, made);
    }
    if (method === "PATCH") {
      const it = store.get(ref);
      if (kind === "meter-properties") {
        if (body.enum_values && !body.type) return json(400, { field: "enum_values", message: "field can only be set in conjunction with 'type'" });
        if (it.enum_values.some((v) => !body.enum_values.includes(v))) return json(400, { message: "Can not remove elements within field" });
        it.lagLeft = lag;
        it.enum_values = body.enum_values;
      } else Object.assign(it, body);
      return json(200, it);
    }
    return json(405, {});
  };
  return Object.assign(fn, { calls, stored, props, vals, meters, byId, addProp });
}
