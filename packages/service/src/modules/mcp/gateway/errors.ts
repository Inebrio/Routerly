export class UpstreamError extends Error {
  /** Last output of a local process on stderr: only for whoever is testing the server, never logged. */
  stderr?: string
}
