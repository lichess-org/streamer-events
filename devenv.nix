{ pkgs, ... }:

{
  # https://devenv.sh/packages/
  packages = [
    pkgs.bun
    pkgs.cloudflared
  ];

  # https://devenv.sh/scripts/
  scripts.monitor.exec = ''
    bun index.ts "$@"
  '';
  scripts.validate.exec = ''
    bun validate.ts "$@"
  '';
  scripts.check-keys.exec = ''
    bun check-keys.ts "$@"
  '';
  scripts.tunnel.exec = ''
    cloudflared tunnel --url http://localhost:''${PORT:-8080} "$@"
  '';

  # on stderr, so `devenv shell -- validate --csv > report.csv` gets only the report
  enterShell = ''
    echo "bun $(bun --version), $(cloudflared --version | head -1)" >&2
    echo "run 'tunnel' to expose port ''${PORT:-8080}, then 'monitor' to start watching ('validate' checks the channel list, 'check-keys' the credentials)" >&2
  '';

  enterTest = ''
    bun --version
    cloudflared --version
  '';
}
