{
  description = "AULA F75 Controller desktop shell: dev shell with nixpkgs' Electron";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      # npm's prebuilt Electron does not run on NixOS. In this shell the npm
      # `electron` CLI is redirected to nixpkgs' build, so `bun run start`,
      # `bun run dev` and `bun run smoke` work unchanged.
      devShells = forAllSystems (pkgs:
        let
          # Same major as package.json's electron pin.
          electron = pkgs.electron_45;
        in
        {
          default = pkgs.mkShell {
            packages = [ electron pkgs.bun pkgs.nodejs pkgs.xvfb-run ];
            ELECTRON_SKIP_BINARY_DOWNLOAD = "1";
            ELECTRON_OVERRIDE_DIST_PATH = "${electron}/bin";
          };
        });

      formatter = forAllSystems (pkgs: pkgs.nixfmt);
    };
}
