// A durable buffer for usage on its way to Solvimon. As Solvimon's ingestion guide advises, SolvimonUsage saves every
// batch here before it sends it and removes it once Solvimon took it (or refused it for good). A batch Solvimon could
// not take (network error, 429, 5xx after the retries) stays and is sent again later, so an outage longer than the
// retries, or a crash or restart during one, loses nothing.
//
// Any object with these three methods works as a store (each may return a Promise):
//   save(events)  keep one batch (an array of at most 50 ingest events) and return its id
//   list()        every kept batch, oldest first, as [{ id, events }]
//   remove(id)    forget a batch once Solvimon took it (or refused it for good)
// fileStore is the one that ships: one JSON file per batch in a folder.
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Keep failed batches as JSON files in dir (created when needed). Each file is written under a temporary name and
 * then renamed, so a crash never leaves half a batch. Several processes may share a folder: a batch two of them
 * send is stored once by Solvimon, because every event carries a fixed reference.
 */
export function fileStore(dir) {
  if (!dir) throw new Error("fileStore: a folder is required");
  const ready = mkdir(dir, { recursive: true });
  return {
    dir,
    async save(events) {
      await ready;
      const id = `${String(Date.now()).padStart(15, "0")}-${randomBytes(4).toString("hex")}`;
      const tmp = join(dir, `.${id}.tmp`);
      await writeFile(tmp, JSON.stringify(events));
      await rename(tmp, join(dir, `${id}.json`));
      return id;
    },
    async list() {
      await ready;
      const names = (await readdir(dir)).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort();
      const out = [];
      for (const name of names) {
        try {
          out.push({ id: name.slice(0, -5), events: JSON.parse(await readFile(join(dir, name), "utf8")) });
        } catch {
          // removed by another process meanwhile, or not ours: skip it
        }
      }
      return out;
    },
    async remove(id) {
      try {
        await unlink(join(dir, `${id}.json`));
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    },
  };
}
