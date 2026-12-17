export interface ProfileAccess {
  /** Filters in the profile language, for example `(literal (param "NODE"))`. */
  readonly exec: readonly string[];
  readonly read: readonly string[];
  readonly write?: readonly string[];
  /** Can be written, and what is in it can also be loaded and started. */
  readonly build?: readonly string[];
  /** Folders from `write` and `build` that cannot be removed or replaced themselves. A link in their place would lead the next program out. */
  readonly roots?: readonly string[];
  readonly fork: boolean;
}

/** The last matching rule wins, so each deny comes before its exceptions. Needs the parameter BOX. */
export const sandboxProfile = ({ exec, read, write = [], build = [], roots = [], fork }: ProfileAccess): string => `(version 1)
(allow default)
(deny network*)
${fork ? '' : '(deny process-fork)'}
(deny process-exec*)
(allow process-exec* ${[...exec, ...build].join(' ')})
(deny mach-lookup)
(deny mach-register)
(deny signal)
(allow signal (target self))
(deny process-info*)
(allow process-info* (target self))
(deny ipc-posix*)
(deny ipc-sysv*)
(deny iokit-open*)
(deny file-write*)
(allow file-write* (subpath (param "BOX")) (literal "/dev/null") ${[...write, ...build].join(' ')})
(deny file-write* (literal (param "BOX")) ${roots.join(' ')})
(deny file-read-data)
(allow file-read-data
  (literal "/") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom")
  (subpath "/usr/lib") (subpath "/usr/share") (subpath "/System/Library")
  (subpath "/System/Cryptexes") (subpath "/System/Volumes/Preboot/Cryptexes")
  (subpath "/private/var/db/dyld") (subpath "/private/var/db/timezone")
  (subpath (param "BOX")) ${[...read, ...write, ...build].join(' ')})
(deny file-map-executable (subpath (param "BOX")) ${write.join(' ')})
`;
