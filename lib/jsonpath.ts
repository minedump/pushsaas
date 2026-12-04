// Resolve a value from a JSON object by a configurable path.
// Supports:  a.b.c          — nested keys
//            arr[0]         — array index
//            arr[key=value] — find array element where element[key] == value
//            arr[*]         — every element: the rest of the path is applied to each
//                             element, the result is a flat array (items[*].product_id)
//            [0] / [*]      — at the start of the path, when the body itself is an array
// A leading "order." is stripped (the webhook body IS the order).
// Example: "fields[name=Трек-номер].value"
export function resolvePath(root: unknown, path: string): unknown {
  if (!path) return undefined;
  const clean = path.replace(/^order\./, "");
  return walk(root, clean.split(".").filter(Boolean));
}

function walk(root: unknown, segs: string[]): unknown {
  let cur: unknown = root;
  for (let i = 0; i < segs.length; i++) {
    if (cur == null) return undefined;
    const m = segs[i].match(/^([^[\]]+)?(?:\[(.+)\])?$/);
    if (!m) return undefined;

    const key = m[1];
    if (key) cur = (cur as Record<string, unknown>)[key];

    const filter = m[2];
    if (filter != null) {
      if (!Array.isArray(cur)) return undefined;
      if (filter === "*") {
        const rest = segs.slice(i + 1);
        const out: unknown[] = [];
        for (const el of cur) {
          const v = rest.length ? walk(el, rest) : el;
          if (v === undefined) continue;
          if (Array.isArray(v) && rest.some((s) => s.includes("[*]"))) out.push(...v);
          else out.push(v);
        }
        return out;
      }
      if (/^\d+$/.test(filter)) {
        cur = cur[Number(filter)];
      } else {
        const eq = filter.indexOf("=");
        const fk = filter.slice(0, eq);
        const fv = filter.slice(eq + 1);
        cur = cur.find((el) => el && String((el as Record<string, unknown>)[fk]) === fv);
      }
    }
  }
  return cur;
}
