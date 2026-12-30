import { ref } from "vue";
import type { ParkTag } from "./types";

// the park tags offered under the note field; Settings edits them
export const parkTags = ref<ParkTag[]>([]);
export const tagColors = ref<string[]>([]);

export async function loadParkTags(): Promise<void> {
  try {
    const r = (await (await fetch("/api/park-tags")).json()) as { tags: ParkTag[]; colors: string[] };
    parkTags.value = r.tags;
    tagColors.value = r.colors;
  } catch {
    /* keep what we have */
  }
}

/** create a tag (or get the existing one with that name) */
export async function createParkTag(name: string): Promise<ParkTag | null> {
  try {
    const r = await fetch("/api/park-tags", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
    if (!r.ok) return null;
    const j = (await r.json()) as { tag: ParkTag; tags: ParkTag[] };
    parkTags.value = j.tags;
    return j.tag;
  } catch {
    return null;
  }
}

export async function saveParkTags(tags: ParkTag[]): Promise<void> {
  try {
    const r = await fetch("/api/park-tags", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tags }) });
    if (r.ok) parkTags.value = ((await r.json()) as { tags: ParkTag[] }).tags;
  } catch {
    /* the list reloads next time */
  }
}
