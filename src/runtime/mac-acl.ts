import { execFileSync } from "node:child_process";

/** Write-class rights in a macOS ACL entry (`ls -le` vocabulary). */
const MAC_ACL_WRITE =
  /\b(write|append|add_file|add_subdirectory|delete|delete_child|writeattr|writeextattr|writesecurity|chown)\b/;

/**
 * Read through `/bin/ls -lde`: Node has no ACL API. A deny entry (macOS homes
 * carry "everyone deny delete") is not a grant. A principal may hold spaces
 * (`group:CORP\\Domain Users`), so it is not matched as one word.
 */
export function macAclGrantsWrite(...paths: string[]): boolean {
  return macAclListingGrantsWrite(
    execFileSync("/bin/ls", ["-lde", ...paths], { encoding: "utf8" }),
  );
}

/** As {@link macAclGrantsWrite}, for a directory and everything in it. */
export function macAclGrantsWriteWithin(dir: string): boolean {
  return macAclListingGrantsWrite(
    // A copied runtime is thousands of files, past the default 1 MB of output.
    execFileSync("/bin/ls", ["-laeR", dir], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }),
  );
}

export function macAclListingGrantsWrite(listing: string): boolean {
  // The rights are the last word of an entry and hold no space, so a name
  // such as `group:Read and write` is never read as a right.
  return listing.split("\n").some((line) => {
    const rights = /^\s*\d+: .+ (?:inherited )?allow (\S+)\s*$/.exec(line)?.[1];
    return rights !== undefined && MAC_ACL_WRITE.test(rights);
  });
}
