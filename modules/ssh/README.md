# @sudohackin/toolring-ssh

Stream stdout from commands declared for a specific SSH connection. Install the package alongside your profile with `pnpm add @sudohackin/toolring-ssh`. In a built checkout you can try the supplied [profile](profile.yaml) directly.

Change `host` to your server or OpenSSH config alias. The Toolring process needs a system `ssh` executable, a verified host key in its known hosts and noninteractive credentials. The remote account must use a POSIX-compatible login shell. Toolring imports this package when preparing a configured SSH connection. It starts an OpenSSH process only when a command runs.

For an alias in the usual OpenSSH config, specifying `host` is sufficient. To select a different config file or an explicit identity, use the following connection settings:

```yaml
connections:
  logs:
    module: ssh
    host: prod-logs
    configFile: /etc/toolring/ssh_config
    allowArbitraryCommands: true
  billing:
    module: ssh
    host: billing.example.invalid
    user: reader
    identityFile: /srv/toolring/keys/billing_reader
    allowArbitraryCommands: true
```

`configFile` and `identityFile` are optional and can be combined. Toolring passes the paths verbatim to OpenSSH as separate `-F` and `-i` arguments. OpenSSH opens the files on the machine running Toolring. Relative paths are relative to the Toolring process's working directory. Explicit `user` and `port` settings become `-l` and `-p`.

```sh
toolring validate modules/ssh/profile.yaml
toolring call modules/ssh/profile.yaml billing_read command=logs | wc -l
toolring call modules/ssh/profile.yaml billing_read command=count_lines
```

The first call streams bytes into a local `wc`. The second selects the two-stage recipe from the profile and runs both stages on the remote host. Each command is either an argv array or a nonempty list of argv arrays. Remote pipelines require Bash and use `pipefail`. Each word is quoted for the remote shell. To limit a published tool to a subset of recipes, restrict its `command` parameter with an enum. Direct module calls, when enabled, use the profile’s module-call policy.

From MCP, invoke `run_bash` with `{"script":"billing_read --command logs | wc -l"}` to filter on the Toolring host. A direct MCP call can receive live bytes through the stdout v1 extension. Clients using the ordinary tool result receive buffered UTF-8 text, subject to Toolring's output limits. [Streaming protocol](../../TOOL-STDOUT.md)

The module uses batch authentication, strict host-key checking and a separate SSH session without a PTY or forwarding. It drains stderr separately, retaining up to 8 KiB for failures. A late SSH error fails the call after any bytes already delivered. Cancellation or an early-closing reader terminates the local SSH client. Detached remote jobs can outlive the session.

## Choose the remote command at call time

Set `allowArbitraryCommands: true` on the SSH connection to accept a caller's shell script. The default is `false`. In Toolring’s `run_bash`, pass the script as one quoted argument:

```sh
ssh.exec --connection logs --script 'tail -f /logs/my-logs.log | grep -m 1 ERROR'
```

OpenSSH sends the script to the remote account’s shell, which interprets its quotes, variables and pipelines and returns its exit status. To run `grep` locally, allow it in the profile’s Bash policy and put the pipe outside the quotes:

```sh
ssh.exec --connection logs --script 'tail -f /logs/my-logs.log' | grep -m 1 ERROR
```

Set the host and user in the [direct-call profile](exec.yaml), then follow a remote log and feed the output to a local process:

```sh
toolring call modules/ssh/exec.yaml ssh.exec --connection logs \
  script='tail -f /logs/my-logs.log' | grep --line-buffered ERROR
```

In MCP, call `toolring_call` with `{"call":"ssh.exec","connection":"logs","args":{"script":"tail -f /logs/my-logs.log"}}`. Supply exactly one of `script`, `command` (a configured recipe name) or `argv` (the executable and its literal arguments).
