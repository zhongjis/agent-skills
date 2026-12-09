# Fixed-output node_modules from bun.lock, after opencode's nix/node_modules.nix.
# Refresh hashes.json after a dependency change: `nix build path:.#orch-node-modules-updater`
# fails and prints the new hash for the current system.
{
  lib,
  stdenvNoCC,
  bun,
  hash ? (lib.importJSON ./hashes.json).nodeModules.${stdenvNoCC.hostPlatform.system},
}:
let
  platform = stdenvNoCC.hostPlatform;
in
stdenvNoCC.mkDerivation {
  pname = "orch-node-modules";
  version = "0";

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../package.json
      ../bun.lock
    ];
  };

  impureEnvVars = lib.fetchers.proxyImpureEnvVars;

  nativeBuildInputs = [ bun ];

  dontConfigure = true;

  buildPhase = ''
    runHook preBuild
    export HOME=$TMPDIR
    export BUN_INSTALL_CACHE_DIR=$(mktemp -d)
    bun install \
      --cpu="${if platform.isAarch64 then "arm64" else "x64"}" \
      --os="${if platform.isLinux then "linux" else "darwin"}" \
      --frozen-lockfile \
      --ignore-scripts \
      --no-progress
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p $out
    cp -R node_modules $out/node_modules
    runHook postInstall
  '';

  dontFixup = true;

  outputHashAlgo = "sha256";
  outputHashMode = "recursive";
  outputHash = hash;

  meta.platforms = [
    "aarch64-linux"
    "x86_64-linux"
    "aarch64-darwin"
  ];
}
