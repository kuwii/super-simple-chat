# Super Simple Chat 的 Nix flake
#
# 用法（在 NixOS / home-manager flake 中）：
#   inputs.super-simple-chat.url = "github:kuwii/super-simple-chat"; # 或 "path:./super-simple-chat"
#   home.packages = [ inputs.super-simple-chat.packages.${system}.default ];
# 本地开发：nix build . # 然后 ./result/bin/super-simple-chat

{
  description = "超轻量级纯静态聊天工具（super-simple-chat）";

  inputs = {
    # 锁定的 nixpkgs 版本（见 flake.lock），保证包的可复现构建
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-25.05";
  };

  outputs = { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];

      # 打包用源码：取 git 跟踪的全部文件——flake.nix/package.nix/bin/ 与
      # app/ 都随 git 提交；.git、.pi/、.playwright-mcp/ 均被 gitignore，不进闭包
      src = nixpkgs.lib.fileset.toSource {
        root = ./.;
        fileset = nixpkgs.lib.fileset.gitTracked ./.;
      };
    in
    {
      packages = nixpkgs.lib.genAttrs systems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          super-simple-chat = pkgs.callPackage ./package.nix { inherit src; };
          # default 别名：让 nix build . / nix run . 可以不带包名直接构建
          default = self.packages.${system}.super-simple-chat;
        });
    };
}
