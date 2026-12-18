import path from "node:path";

export const TARGETS = [
  { os: "darwin", cpu: "arm64", triple: "aarch64-apple-darwin", exe: "ts-silk" },
  { os: "darwin", cpu: "x64", triple: "x86_64-apple-darwin", exe: "ts-silk" },
  { os: "linux", cpu: "arm64", triple: "aarch64-unknown-linux-gnu", exe: "ts-silk" },
  { os: "linux", cpu: "x64", triple: "x86_64-unknown-linux-gnu", exe: "ts-silk" },
  { os: "win32", cpu: "x64", triple: "x86_64-pc-windows-msvc", exe: "ts-silk.exe" },
];

export function releaseBinary(root) {
  const target = TARGETS.find(t => t.os === process.platform && t.cpu === process.arch);
  if (!target) throw new Error(`Unsupported platform ${process.platform}-${process.arch}`);
  return path.join(root, "build", target.triple, "release", target.exe);
}
