{
  description = "Profile-aware agent skills and bootstrap packs";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  inputs.nixpkgs-intel-darwin.url = "github:NixOS/nixpkgs/nixos-26.05";

  outputs =
    { nixpkgs, nixpkgs-intel-darwin, ... }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      orchSource = nixpkgs.lib.fileset.toSource {
        root = ./orch;
        fileset = nixpkgs.lib.fileset.unions [
          ./orch/package.json
          ./orch/src
        ];
      };
      # Unstable dropped Intel macOS; 26.05 is its last supported package set.
      pkgsFor =
        system:
        (if system == "x86_64-darwin" then nixpkgs-intel-darwin else nixpkgs).legacyPackages.${system};
      orchRuntimeInputs =
        pkgs: with pkgs; [
          nodejs_24
          git
          gh
          jq
          yq-go
          python3
          bash
          coreutils
        ];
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
        in
        {
          skill-packs = skillPacks;
          default = skillPacks;
          orch = pkgs.writeShellApplication {
            name = "orch";
            runtimeInputs = orchRuntimeInputs pkgs;
            text = ''
              export ORCH_REVIEW_DIFF=${./skills/engineering/axis-review/scripts/review-diff.sh}
              export ORCH_REVIEWERS=${./skills/productivity/swarm-mind/scripts/reviewers.sh}
              export ORCH_PR_WAIT=${./skills/productivity/babysit-pr/scripts/pr-wait}
              export ORCH_BOT_ACTIVE=${./skills/productivity/babysit-pr/scripts/bot-active.sh}
              export ORCH_PUSH_PINNED=${./skills/tools/git-master/scripts/push-pinned.sh}
              export ORCH_MODE_SKILL_DIR=${./skills/productivity/orchestrate-mode}
              export ORCH_WORKER_SKILL=${./skills/productivity/orchestrate-worker/SKILL.md}
              export ORCH_QUIRKS=${./skills/productivity/orchestrate-host}/references/agent-quirks.md
              exec node ${orchSource}/src/cli.ts "$@"
            '';
          };
        }
      );
    in
    {
      lib = import ./lib;
      inherit packages;
      checks = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
          beads =
            if system == "x86_64-darwin" then
              pkgs.callPackage (nixpkgs + "/pkgs/by-name/be/beads/package.nix") { }
            else
              pkgs.beads;
          # Declaration-only inputs; nothing is installed by npm or added to the wrapper.
          nodeTypes = pkgs.fetchurl {
            url = "https://registry.npmjs.org/@types/node/-/node-24.19.4.tgz";
            hash = "sha256-hpC/6B3NDdTGIoTt1KsFJr4V2uHWZUp9ZSxcyvIoiic=";
          };
          undiciTypes = pkgs.fetchurl {
            url = "https://registry.npmjs.org/undici-types/-/undici-types-7.24.6.tgz";
            hash = "sha256-Kr9ZWoa4fdIpUSGISOxK2JwBjbDmVnFtwEuLL5KQoPQ=";
          };
        in
        {
          orch =
            pkgs.runCommand "orch-check"
              {
                nativeBuildInputs = orchRuntimeInputs pkgs ++ [
                  pkgs.typescript
                  beads
                ];
              }
              ''
                    export HOME="$TMPDIR"
                    mkdir -p orch/node_modules/@types/node orch/node_modules/undici-types
                    cp -r ${./orch/src} orch/src
                    cp -r ${./orch/test} orch/test
                    cp ${./orch/RULES.md} orch/RULES.md
                    cp ${./orch/package.json} orch/package.json
                cp ${./orch/tsconfig.json} orch/tsconfig.json
                    tar -xf ${nodeTypes} --strip-components=1 -C orch/node_modules/@types/node
                    tar -xf ${undiciTypes} --strip-components=1 -C orch/node_modules/undici-types
                    tsc --noEmit -p orch
                    node --test 'orch/test/**/*.test.ts'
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
