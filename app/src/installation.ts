// The installation id: made once and kept for the life of the install. It is how the service knows this
// device when it registers and when it drives a handoff (`?device=`). It says nothing about the owner.
import { uuid } from "expo";
import * as Application from "expo-application";
import { File, Paths } from "expo-file-system";

const FILE = "installation.json";

/**
 * Kept beside the vendor id iOS gives the app. A backup restored onto another phone brings the file but
 * not the vendor id, so that phone makes its own id instead of taking over this one's registration.
 */
async function load(): Promise<string> {
  const vendor = await Application.getIosIdForVendorAsync().catch(() => null);
  const file = new File(Paths.document, FILE);
  try {
    if (file.exists) {
      const kept = JSON.parse(await file.text()) as { id?: unknown; vendor?: unknown };
      const ok = typeof kept.id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(kept.id);
      // No vendor id yet (before the first unlock): keep what is there rather than make a new one.
      if (ok && (vendor === null || kept.vendor === null || kept.vendor === vendor)) return kept.id as string;
    }
  } catch {}
  const id = uuid.v4();
  try {
    if (file.exists) file.delete();
    file.create();
    file.write(JSON.stringify({ id, vendor }));
  } catch {}
  return id;
}

let loading: Promise<string> | null = null;
/** This install's id; the same promise for every caller. */
export const installationId = () => {
  loading ??= load();
  return loading;
};
