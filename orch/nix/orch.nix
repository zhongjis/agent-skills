# Compiled `orch` binary, after opencode's nix/opencode.nix.
{
  lib,
  stdenvNoCC,
  callPackage,
  bun,
  makeBinaryWrapper,
  git,
  gh,
  jq,
  python3,
  bash,
  coreutils,
  reviewDiff,
  modeSkillDir,
  swarmSkillDir,
  node_modules ? callPackage ./node-modules.nix { },
}:
stdenvNoCC.mkDerivation {
  pname = "orch";
  version = "0";

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../package.json
      ../bun.lock
      ../tsconfig.json
      ../src
      ../contracts
      ../playbooks
      ../references
    ];
  };

  nativeBuildInputs = [
    bun
    makeBinaryWrapper
  ];

  configurePhase = ''
    runHook preConfigure
    cp -R ${node_modules}/node_modules node_modules
    chmod -R u+w node_modules
    runHook postConfigure
  '';

  buildPhase = ''
    runHook preBuild
    export HOME=$TMPDIR
    bun build --compile src/cli.ts --outfile orch
    runHook postBuild
  '';

  # bd and hc come from the caller's PATH, not from this wrapper.
  installPhase = ''
    runHook preInstall
    install -Dm755 orch $out/libexec/orch
    mkdir -p $out/share/orch
    cp -r contracts playbooks references $out/share/orch/
    makeBinaryWrapper $out/libexec/orch $out/bin/orch \
      --set ORCH_REVIEW_DIFF ${reviewDiff} \
      --set ORCH_MODE_SKILL_DIR ${modeSkillDir} \
      --set ORCH_ASSETS_DIR $out/share/orch \
      --set ORCH_SWARM_SKILL_DIR ${swarmSkillDir} \
      --prefix PATH : ${
        lib.makeBinPath [
          git
          gh
          jq
          python3
          bash
          coreutils
        ]
      }
    runHook postInstall
  '';

  # Stripping or patching the binary breaks Bun's embedded payload.
  dontFixup = true;

  passthru = { inherit node_modules; };

  meta = {
    description = "Guarded orchestration building blocks for the orchestrate-* skills";
    mainProgram = "orch";
    inherit (node_modules.meta) platforms;
  };
}
