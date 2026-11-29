# Nix package definition for Super Simple Chat
#
# A pure static site plus a local HTTP server launcher, with no compile step (stdenvNoCC). The build only does three things:
# 1) Copy the app/ static site verbatim into $out/app
#    (the launcher bin/super-simple-chat resolves ../app from its own readlink'ed path to locate the site,
#     so app/ must be installed as $out/app next to bin/)
# 2) Run dev/cache-bust.sh, shared with CI, replacing ?v=__CACHE_BUST__ and the
#    code repository link placeholders in the HTML
# 3) Install the launcher and prepend nixpkgs' python3 to PATH with makeWrapper,
#    so that even when the user's system has no python3 (a pure home.packages setup),
#    `command -v python3` inside the launcher still finds the interpreter from the store,
#    and it therefore never falls back to downloading http-server on the fly with npx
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

    # Static site (replacement happens after copying to $out, so $src is untouched)
    mkdir -p $out/app
    cp -r $src/app/. $out/app/
    bash ./dev/cache-bust.sh $out/app ${codeRepoLink}

    # Launcher (./bin in the build directory is bin/ in the source)
    mkdir -p $out/bin
    install -m755 $src/bin/super-simple-chat $out/bin/super-simple-chat

    # Prepend nixpkgs python3's bin directory to PATH (wrapProgram moves the original script to
    # the hidden file .super-simple-chat-wrapped and generates a wrapper script with the same name)
    wrapProgram $out/bin/super-simple-chat \
      --prefix PATH : "${python3}/bin"

    runHook postInstall
  '';

  meta = with lib; {
    description = "Ultra-lightweight pure-static chat tool that talks to any OpenAI-compatible LLM API, with data stored locally in the browser";
    homepage = codeRepoLink;
    license = licenses.mit;
    platforms = platforms.all;
    mainProgram = "super-simple-chat";
  };
}
