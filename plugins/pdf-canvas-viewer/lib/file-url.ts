import type { PluginFileOpenerSource } from "@get-bb/plugin-sdk/app";

/** Encodes each path segment but keeps the separators. */
function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/**
 * The bb API URL that serves the raw bytes of a file opened by a
 * `fileOpener`. Mirrors the built-in `pdf-preview` plugin (bb 0.50.1), so the
 * same files open and the same auth applies. Returns null when the source does
 * not carry enough context (the caller then shows bb's own preview).
 */
export function fileUrl(path: string, source: PluginFileOpenerSource): string | null {
  const relative = path.replace(/^\/+/u, "");
  // `fetch` collapses dot segments, which would let a crafted path reach
  // another API route; bb never hands out such paths.
  if (relative.split("/").some((segment) => segment === "." || segment === "..")) return null;
  const encoded = encodePath(relative);
  switch (source.kind) {
    case "workspace": {
      if (source.environmentId !== null) {
        return `/api/v1/environments/${encodeURIComponent(source.environmentId)}/files/${encoded}`;
      }
      if (source.projectId !== null) {
        const project = `/api/v1/projects/${encodeURIComponent(source.projectId)}`;
        return source.experimental_hostId
          ? `${project}/hosts/${encodeURIComponent(source.experimental_hostId)}/files/${encoded}`
          : `${project}/files/${encoded}`;
      }
      return null;
    }
    case "host":
      return source.threadId === null
        ? null
        : `/api/v1/threads/${encodeURIComponent(source.threadId)}/host-files/${encoded}`;
    case "thread-storage":
      return source.threadId === null
        ? null
        : `/api/v1/threads/${encodeURIComponent(source.threadId)}/thread-storage/files/${encoded}`;
    default:
      return null;
  }
}

/** Last path segment, used as the download file name. */
export function fileName(path: string): string {
  const parts = path.split(/[\\/]/u).filter((part) => part.length > 0);
  return parts.at(-1) ?? "document.pdf";
}
