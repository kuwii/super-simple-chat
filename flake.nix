# Super Simple Chat 的 Nix flake
#
# 用法（在 NixOS / home-manager flake 中）：
#   inputs.super-simple-chat.url = "github:kuwii/super-simple-chat"; # 或 "path:./super-simple-chat"
#   home.packages = [ inputs.super-simple-chat.packages.${system}.default ];
# NixOS 上以 systemd 服务常驻运行：
#   imports = [ inputs.super-simple-chat.nixosModules.super-simple-chat ];
#   services.super-simple-chat.enable = true;
# 本地开发：nix build . # 然后 ./result/bin/super-simple-chat

{
  description = "超轻量级纯静态聊天工具（super-simple-chat）";

  inputs = {
    # 锁定的 nixpkgs unstable 版本（见 flake.lock），保证包的可复现构建
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

    # nixpkgs unstable 已不再支持 Intel macOS，x86_64-darwin 包改用
    # 最后一个仍支持它的 Darwin 发行分支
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
          # 把 flake 自身作为源码传入：nix 直接用 flake fetcher 取回的那份源码
          # （git 输入 → 按 rev 锁定的干净检出；path: 输入 → 整个工作目录），
          # 不用 lib.fileset.gitTracked（后者在 path: 输入下会报错）
          super-simple-chat = pkgs.callPackage ./package.nix { src = self; };
          # default 别名：让 nix build . / nix run . 可以不带包名直接构建
          default = self.packages.${system}.super-simple-chat;
        });

      # NixOS 模块：把静态文件服务注册为 systemd 服务。
      # 模块与目标系统无关（包引用在求值期由 config.nixpkgs.system 决定），故不随系统嵌套
      nixosModules.super-simple-chat =
        { config, lib, ... }:
        {
          options.services.super-simple-chat = lib.mkOption {
            type = lib.types.submodule {
              options.enable = lib.mkEnableOption "super-simple-chat systemd service";
              options.port = lib.mkOption {
                type = lib.types.port;
                default = 9998;
                description = "监听端口（服务固定绑定 127.0.0.1）";
              };
            };
            default = { };
            description = "以 systemd 服务形式运行 super-simple-chat 静态文件服务器。";
          };

          config = lib.mkIf config.services.super-simple-chat.enable {
            systemd.services.super-simple-chat = {
              description = "Super Simple Chat static file server";
              after = [ "network.target" ];
              wantedBy = [ "multi-user.target" ];
              serviceConfig = {
                ExecStart =
                  "${lib.getExe self.packages.${config.nixpkgs.system}.super-simple-chat} --port ${toString config.services.super-simple-chat.port}";
                # 站点是只读静态文件，服务自身无任何状态 → 动态用户即可
                DynamicUser = true;
                Restart = "on-failure";
                RestartSec = 2;
              };
            };
          };
        };
    };
}
