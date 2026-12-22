{
  description = "Profile-aware agent skills and bootstrap packs";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      pkgsFor = system: nixpkgs.legacyPackages.${system};
      orchFor =
        pkgs:
        pkgs.callPackage ./orch/nix/orch.nix {
          reviewDiff = ./skills/engineering/axis-review/scripts/review-diff.sh;
          modeSkillDir = ./skills/productivity/orchestrate-mode;
          swarmSkillDir = ./skills/productivity/swarm-mind;
        };
      orchDevFor =
        pkgs:
        pkgs.writeShellScriptBin "orch" ''
          root="''${ORCH_DEV_ROOT:?ORCH_DEV_ROOT unset; enter the repository through direnv}"
          export ORCH_REVIEW_DIFF="''${ORCH_REVIEW_DIFF:-$root/skills/engineering/axis-review/scripts/review-diff.sh}"
          export ORCH_MODE_SKILL_DIR="''${ORCH_MODE_SKILL_DIR:-$root/skills/productivity/orchestrate-mode}"
          export ORCH_ASSETS_DIR="''${ORCH_ASSETS_DIR:-$root/orch}"
          export ORCH_SWARM_SKILL_DIR="''${ORCH_SWARM_SKILL_DIR:-$root/skills/productivity/swarm-mind}"
          # Fresh worktrees lack the gitignored node_modules; stdout stays clean for JSON callers.
          [ -d "$root/orch/node_modules" ] || ${pkgs.bun}/bin/bun install --cwd "$root/orch" --frozen-lockfile >&2
          exec ${pkgs.bun}/bin/bun "$root/orch/src/cli.ts" "$@"
        '';
      packages = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
          skillPacks = pkgs.writeShellApplication {
            name = "skill-packs";
            runtimeInputs = [
              pkgs.jq
              pkgs.skills
            ];
            text = ''
              export PACKS_DIR=${./packs}
              exec ${./packs.sh} "$@"
            '';
          };
          orch = orchFor pkgs;
        in
        {
          skill-packs = skillPacks;
          default = skillPacks;
          inherit orch;
          # Fails with the correct hash for orch/nix/hashes.json after a dependency change.
          orch-node-modules-updater = orch.node_modules.override { hash = pkgs.lib.fakeHash; };
        }
      );
    in
    {
      lib = import ./lib;
      inherit packages;
      devShells = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
          orchDev = orchDevFor pkgs;
        in
        {
          default = pkgs.mkShell {
            packages = with pkgs; [
              bashInteractive
              orchDev
              bun
              git
              gh
              jq
              python3
            ];
          };
        }
      );
      checks = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
          orch = packages.${system}.orch;
          orchDev = orchDevFor pkgs;
        in
        {
          instruction-budget = pkgs.runCommand "orchestration-instruction-budget" { } ''
            bash ${./tests}/instruction-budget-test.sh
            bash ${./tests/instruction-budget.sh} ${./.} ${./tests/instruction-budgets.txt}
            touch "$out"
          '';
          repo-layout = pkgs.runCommand "repo-layout" { nativeBuildInputs = [ pkgs.jq ]; } ''
            bash ${./tests/repo-layout.sh} ${./.}
            touch "$out"
          '';
          orch =
            pkgs.runCommand "orch-check"
              {
                nativeBuildInputs = with pkgs; [
                  bun
                  beads
                  ps
                  git
                  gh
                  jq
                  python3
                  bash
                  coreutils
                ];
              }
              ''
                    export HOME="$TMPDIR"
                    mkdir -p orch
                    cp -r ${./orch/src} orch/src
                    cp -r ${./orch/test} orch/test
                    cp ${./orch/RULES.md} orch/RULES.md
                    cp ${./orch/package.json} orch/package.json
                    cp ${./orch/tsconfig.json} orch/tsconfig.json
                    cp -R ${orch.node_modules}/node_modules orch/node_modules
                    chmod -R u+w orch
                    mkdir -p skills/productivity skills/engineering/axis-review/scripts
                    cp ${./skills/engineering/axis-review/scripts/review-diff.sh} skills/engineering/axis-review/scripts/review-diff.sh
                    patchShebangs skills/engineering/axis-review/scripts/review-diff.sh
                    cp -r ${./skills/productivity/babysit-pr} skills/productivity/babysit-pr
                    cp -r ${./skills/productivity/orchestrate-mode} skills/productivity/orchestrate-mode
                    cp -r ${./skills/productivity/swarm-mind} skills/productivity/swarm-mind
                    cp -r ${./orch/contracts} orch/contracts
                    cp -r ${./orch/references} orch/references
                    cp -r ${./orch/playbooks} orch/playbooks
                    (
                      export ORCH_DEV_ROOT="$PWD"
                      export PATH="${pkgs.writeShellScriptBin "hc" "exit 0"}/bin:$PATH"
                      for cli in ${orch}/bin/orch ${orchDev}/bin/orch; do
                        "$cli" doctor --json > doctor.json
                        worker=$(jq -er '.checks[] | select(.name == "ORCH_ASSETS_DIR" and .ok) | .path' doctor.json)
                        mode=$(jq -er '.checks[] | select(.name == "ORCH_MODE_SKILL_DIR" and .ok) | .path' doctor.json)
                        diff -r orch/contracts "$worker/contracts"
                        diff -r orch/references "$worker/references"
                        swarm=$("$cli" --skill | sed -n 's/^Swarm mind: //p')
                        diff skills/productivity/swarm-mind/SKILL.md "$swarm"
                        diff -r orch/playbooks "$worker/playbooks"
                        diff -r skills/productivity/orchestrate-mode/references "$mode/references"
                      done
                    )
                    cd orch
                    bun --bun node_modules/typescript/bin/tsc --noEmit -p .
                    bun run test
                    bun run test:real
                    ${orch}/bin/orch --help >/dev/null
                    ${orch}/bin/orch --skill | grep -q orch
                    status=0; ${orch}/bin/orch epic nope 2>/dev/null || status=$?
                    [ "$status" = 2 ]
                    # Reap's Git hook must work from the compiled binary, not only under bun. The unwrapped
                    # binary keeps the fixtures' fake tools first on PATH.
                    ORCH_TEST_BIN=${orch}/libexec/orch bun test --timeout 180000 test/integration/worker-reap.test.ts \
                      --test-name-pattern 'merged full reap validates|reap refuses a ref changed immediately before Git starts branch deletion'
                    touch "$out"
              '';
        }
      );
      apps = forAllSystems (
        system:
        let
          app = {
            type = "app";
            program = "${packages.${system}.skill-packs}/bin/skill-packs";
          };
        in
        {
          packs = app;
          default = app;
        }
      );
    };
}
