import { statSync } from "node:fs";
import { join } from "node:path";

const REPOSITORY = "https://github.com/vAPI-Network/vapi-network";

/**
 * npm shows a README outside the repository, so its relative links must point
 * at GitHub. Absolute URLs, mail links and same-page anchors stay as they are.
 */
export function absoluteReadmeLinks(markdown, repositoryRoot) {
  return markdown.replace(
    /\]\((?![a-z][a-z0-9+.-]*:|#|\/\/)(?:\.\/)?([^)\s]+)\)/giu,
    (_link, target) => {
      const path = target.split("#")[0];
      const kind = statSync(join(repositoryRoot, path)).isDirectory() ? "tree" : "blob";
      return `](${REPOSITORY}/${kind}/main/${target})`;
    },
  );
}
