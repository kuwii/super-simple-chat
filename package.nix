# Super Simple Chat 的 Nix 包定义
#
# 纯静态网站 + 本地 HTTP 服务启动器，无编译步骤（stdenvNoCC）。构建期只做三件事：
# 1) 把 app/ 静态站点原样拷入 $out/app
#    （启动器 bin/super-simple-chat 用自身路径 readlink 解析 ../app 定位站点，
#      因此 app/ 必须安装在 bin/ 的同级目录 $out/app 下）
# 2) 跑与 CI 共用的 dev/cache-bust.sh，替换 HTML 中的 ?v=__CACHE_BUST__ 与
#    代码仓库链接占位符
# 3) 安装启动器并用 makeWrapper 把 nixpkgs 的 python3 前置到 PATH，
#    保证用户系统没有 python3（纯 home.packages 场景）时，
#    启动器里 `command -v python3` 也能命中 store 内的解释器，
#    从而永远不会走到 npx 现下载 http-server 的回退分支
{ stdenvNoCC
, makeWrapper
, python3
, lib
, src
, codeRepoLink ? "https://github.com/kuwii/super-simple-chat"
}:

stdenvNoCC.mkDerivation rec {
  pname = "super-simple-chat";
  version = "unversioned";

  inherit src;
  dontBuild = true;

  nativeBuildInputs = [ makeWrapper ];

  installPhase = ''
    runHook preInstall

    # 静态站点（拷到 $out 后再做替换，不改动 $src）
    mkdir -p $out/app
    cp -r $src/app/. $out/app/
    bash ./dev/cache-bust.sh $out/app ${codeRepoLink}

    # 启动器（构建目录中 ./bin 即源码里的 bin/）
    mkdir -p $out/bin
    install -m755 $src/bin/super-simple-chat $out/bin/super-simple-chat

    # 把 nixpkgs python3 的 bin 目录前置到 PATH（wrapProgram 将原脚本移入
    # 隐藏文件 .super-simple-chat-wrapped 再生成同名的包装脚本）
    wrapProgram $out/bin/super-simple-chat \
      --prefix PATH : "${python3}/bin"

    runHook postInstall
  '';

  meta = with lib; {
    description = "超轻量级纯静态聊天工具，与任意 OpenAI 兼容 LLM API 通信，数据保存在浏览器本地";
    homepage = codeRepoLink;
    license = licenses.mit;
    platforms = platforms.all;
    mainProgram = "super-simple-chat";
  };
}
