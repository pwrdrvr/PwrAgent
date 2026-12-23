declare namespace NodeJS {
  // Same types as electron.d.ts, so desktop sources check here as they do in
  // the desktop projects.
  interface Process {
    readonly resourcesPath: string;
    readonly defaultApp: boolean;
  }
}
