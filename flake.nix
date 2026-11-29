# Nix flake for Super Simple Chat
#
# Usage (in a NixOS / home-manager flake):
#   inputs.super-simple-chat.url = "github:kuwii/super-simple-chat"; # or "path:./super-simple-chat"
#   home.packages = [ inputs.super-simple-chat.packages.${system}.default ];
# Run it persistently as a systemd service on NixOS:
#   imports = [ inputs.super-simple-chat.nixosModules.super-simple-chat ];
#   services.super-simple-chat.enable = true;
# Local development: nix build . # then ./result/bin/super-simple-chat

{
  description = "Ultra-lightweight pure-static chat tool (super-simple-chat)";

  inputs = {
    # Pinned nixpkgs unstable revision (see flake.lock), keeping the package build reproducible
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

    # nixpkgs unstable no longer supports Intel macOS, so the x86_64-darwin package uses
    # the last Darwin release branch that still supports it
    nixpkgs-darwin-x64.url = "github:NixOS/nixpkgs/nixpkgs-26.05-darwin";
  };

  outputs = { self, nixpkgs, nixpkgs-darwin-x64 }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      nixpkgsFor = system: if system == "x86_64-darwin" then nixpkgs-darwin-x64 else nixpkgs;
    in
    {
      packages = nixpkgs.lib.genAttrs systems (system:
        let
          pkgs = (nixpkgsFor system).legacyPackages.${system};
        in
        {
          # Pass the flake itself as the source: nix uses exactly the source fetched by the flake fetcher
          # (git input → a clean checkout pinned to the rev; path: input → the whole working directory),
          # and not lib.fileset.gitTracked (which errors on a path: input)
          super-simple-chat = pkgs.callPackage ./package.nix { src = self; };
          # default alias: lets nix build . / nix run . build without naming a package
          default = self.packages.${system}.super-simple-chat;
        });

      # NixOS module: registers the static file server as a systemd service.
      # The module is target-system agnostic (the package reference is resolved by config.nixpkgs.system at eval time), so it is not nested per system
      nixosModules.super-simple-chat =
        { config, lib, ... }:
        {
          options.services.super-simple-chat = lib.mkOption {
            type = lib.types.submodule {
              options.enable = lib.mkEnableOption "super-simple-chat systemd service";
              options.port = lib.mkOption {
                type = lib.types.port;
                default = 9998;
                description = "Listen port (the service always binds to 127.0.0.1)";
              };
            };
            default = { };
            description = "Run the super-simple-chat static file server as a systemd service.";
          };

          config = lib.mkIf config.services.super-simple-chat.enable {
            systemd.services.super-simple-chat = {
              description = "Super Simple Chat static file server";
              after = [ "network.target" ];
              wantedBy = [ "multi-user.target" ];
              serviceConfig = {
                ExecStart =
                  "${lib.getExe self.packages.${config.nixpkgs.system}.super-simple-chat} --port ${toString config.services.super-simple-chat.port}";
                # The site is read-only static files and the service itself is stateless → a dynamic user is enough
                DynamicUser = true;
                Restart = "on-failure";
                RestartSec = 2;
              };
            };
          };
        };
    };
}
