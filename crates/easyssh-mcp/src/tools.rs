//! The tools, in a fixed order, with their JSON Schemas and argument parsing.

use serde_json::{json, Map, Value};

pub const MAX_TERMINAL_LINES: usize = 2000;
pub const DEFAULT_TERMINAL_LINES: usize = 200;
pub const MAX_TIMEOUT_SECS: u64 = 300;
pub const DEFAULT_TIMEOUT_SECS: u64 = 60;
pub const MAX_FILE_BYTES: usize = 1024 * 1024;
/// stdout, stderr and terminal text are cut at this many bytes.
pub const MAX_OUTPUT_BYTES: usize = 256 * 1024;
pub const MAX_INPUT_CHARS: usize = 16 * 1024;
pub const MAX_COMMAND_CHARS: usize = 16 * 1024;
pub const MAX_PATH_CHARS: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tool {
    ListHosts,
    ListSessions,
    ReadTerminal,
    OpenSession,
    RunCommand,
    SendInput,
    ListFiles,
    ReadFile,
    WriteFile,
    ServerStatus,
}

/// Every tool, in the order `tools/list` returns them.
pub const ALL: [Tool; 10] = [
    Tool::ListHosts,
    Tool::ListSessions,
    Tool::ReadTerminal,
    Tool::OpenSession,
    Tool::RunCommand,
    Tool::SendInput,
    Tool::ListFiles,
    Tool::ReadFile,
    Tool::WriteFile,
    Tool::ServerStatus,
];

impl Tool {
    pub fn name(self) -> &'static str {
        match self {
            Tool::ListHosts => "list_hosts",
            Tool::ListSessions => "list_sessions",
            Tool::ReadTerminal => "read_terminal",
            Tool::OpenSession => "open_session",
            Tool::RunCommand => "run_command",
            Tool::SendInput => "send_input",
            Tool::ListFiles => "list_files",
            Tool::ReadFile => "read_file",
            Tool::WriteFile => "write_file",
            Tool::ServerStatus => "server_status",
        }
    }

    pub fn from_name(name: &str) -> Option<Tool> {
        ALL.into_iter().find(|tool| tool.name() == name)
    }

    /// Act tools change something and follow the permission level; read
    /// tools never ask.
    pub fn is_act(self) -> bool {
        matches!(
            self,
            Tool::OpenSession | Tool::RunCommand | Tool::SendInput | Tool::WriteFile
        )
    }

    fn title(self) -> &'static str {
        match self {
            Tool::ListHosts => "List hosts",
            Tool::ListSessions => "List open terminals",
            Tool::ReadTerminal => "Read a terminal",
            Tool::OpenSession => "Open a terminal",
            Tool::RunCommand => "Run a command",
            Tool::SendInput => "Type into a terminal",
            Tool::ListFiles => "List files",
            Tool::ReadFile => "Read a file",
            Tool::WriteFile => "Write a file",
            Tool::ServerStatus => "Server status",
        }
    }

    fn description(self) -> &'static str {
        match self {
            Tool::ListHosts => "List the saved SSH hosts: id, name, group, tags and environment. Never includes passwords, keys or addresses of credentials.",
            Tool::ListSessions => "List the terminal tabs that are open in AnixOps SSH: session id, host, title and whether it is connected.",
            Tool::ReadTerminal => "Read the text of an open terminal: the visible screen and the recent scrollback, newest last. Secrets are removed.",
            Tool::OpenSession => "Open a terminal tab for a host in AnixOps SSH and return its session id. The user is asked to approve.",
            Tool::RunCommand => "Run one command on a host over a separate non-interactive channel of the existing connection (the host must already be connected, for example with open_session). Returns stdout, stderr and the exit code. The user is asked to approve.",
            Tool::SendInput => "Type text into an open interactive terminal. A newline is added only with enter=true. The user is asked to approve.",
            Tool::ListFiles => "List a remote directory over SFTP.",
            Tool::ReadFile => "Read a remote file over SFTP (at most 1 MiB). Binary files are refused unless encoding is base64.",
            Tool::WriteFile => "Write a remote file over SFTP, atomically (a temporary file, then a rename). The user is asked to approve.",
            Tool::ServerStatus => "Read the host's CPU, memory, disk and load, as the monitor shows them. The host must be connected.",
        }
    }

    pub fn input_schema(self) -> Value {
        let host = json!({"type": "string", "description": "A host id from list_hosts."});
        let session = json!({"type": "string", "description": "A session id from list_sessions or open_session."});
        let (properties, required): (Value, Vec<&str>) = match self {
            Tool::ListHosts | Tool::ListSessions => (json!({}), vec![]),
            Tool::ReadTerminal => (
                json!({
                    "session_id": session,
                    "max_lines": {"type": "integer", "minimum": 1, "maximum": MAX_TERMINAL_LINES, "default": DEFAULT_TERMINAL_LINES, "description": "How many lines, counted from the end."}
                }),
                vec!["session_id"],
            ),
            Tool::OpenSession | Tool::ServerStatus => (json!({"host_id": host}), vec!["host_id"]),
            Tool::RunCommand => (
                json!({
                    "host_id": host,
                    "command": {"type": "string", "maxLength": MAX_COMMAND_CHARS, "description": "The command line, run by the login shell."},
                    "timeout_secs": {"type": "integer", "minimum": 1, "maximum": MAX_TIMEOUT_SECS, "default": DEFAULT_TIMEOUT_SECS}
                }),
                vec!["host_id", "command"],
            ),
            Tool::SendInput => (
                json!({
                    "session_id": session,
                    "text": {"type": "string", "maxLength": MAX_INPUT_CHARS},
                    "enter": {"type": "boolean", "default": false, "description": "Press Enter after the text."}
                }),
                vec!["session_id", "text"],
            ),
            Tool::ListFiles => (
                json!({
                    "host_id": host,
                    "path": {"type": "string", "maxLength": MAX_PATH_CHARS, "default": ".", "description": "A directory; relative paths start at the home directory."}
                }),
                vec!["host_id"],
            ),
            Tool::ReadFile => (
                json!({
                    "host_id": host,
                    "path": {"type": "string", "maxLength": MAX_PATH_CHARS},
                    "encoding": {"type": "string", "enum": ["utf8", "base64"], "default": "utf8"}
                }),
                vec!["host_id", "path"],
            ),
            Tool::WriteFile => (
                json!({
                    "host_id": host,
                    "path": {"type": "string", "maxLength": MAX_PATH_CHARS},
                    "content": {"type": "string", "description": "At most 1 MiB once decoded."},
                    "encoding": {"type": "string", "enum": ["utf8", "base64"], "default": "utf8"}
                }),
                vec!["host_id", "path", "content"],
            ),
        };
        json!({
            "type": "object",
            "properties": properties,
            "required": required,
            "additionalProperties": false
        })
    }

    /// The entry in a `tools/list` result.
    pub fn definition(self) -> Value {
        json!({
            "name": self.name(),
            "title": self.title(),
            "description": self.description(),
            "inputSchema": self.input_schema(),
            "annotations": {
                "readOnlyHint": !self.is_act(),
                "destructiveHint": matches!(self, Tool::RunCommand | Tool::SendInput | Tool::WriteFile),
                "openWorldHint": false
            }
        })
    }
}

pub fn definitions() -> Vec<Value> {
    ALL.into_iter().map(Tool::definition).collect()
}

/// Typed arguments of a call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Call {
    ListHosts,
    ListSessions,
    ReadTerminal {
        session_id: String,
        max_lines: usize,
    },
    OpenSession {
        host_id: String,
    },
    RunCommand {
        host_id: String,
        command: String,
        timeout_secs: u64,
    },
    SendInput {
        session_id: String,
        text: String,
        enter: bool,
    },
    ListFiles {
        host_id: String,
        path: String,
    },
    ReadFile {
        host_id: String,
        path: String,
        base64: bool,
    },
    WriteFile {
        host_id: String,
        path: String,
        content: Vec<u8>,
    },
    ServerStatus {
        host_id: String,
    },
}

struct Args<'a>(&'a Map<String, Value>);

impl Args<'_> {
    fn string(&self, key: &str, max_chars: usize) -> Result<String, String> {
        match self.0.get(key) {
            Some(Value::String(text)) if text.chars().count() <= max_chars => Ok(text.clone()),
            Some(Value::String(_)) => Err(format!("{key} is longer than {max_chars} characters")),
            Some(_) => Err(format!("{key} must be a string")),
            None => Err(format!("{key} is required")),
        }
    }

    fn non_empty(&self, key: &str, max_chars: usize) -> Result<String, String> {
        let text = self.string(key, max_chars)?;
        if text.trim().is_empty() {
            return Err(format!("{key} must not be empty"));
        }
        Ok(text)
    }

    fn optional_string(&self, key: &str, max_chars: usize) -> Result<Option<String>, String> {
        if self.0.get(key).is_none_or(Value::is_null) {
            return Ok(None);
        }
        self.string(key, max_chars).map(Some)
    }

    fn integer(&self, key: &str, default: u64, min: u64, max: u64) -> Result<u64, String> {
        match self.0.get(key) {
            None | Some(Value::Null) => Ok(default),
            Some(value) => match value.as_u64() {
                Some(n) if (min..=max).contains(&n) => Ok(n),
                _ => Err(format!("{key} must be an integer from {min} to {max}")),
            },
        }
    }

    fn boolean(&self, key: &str) -> Result<bool, String> {
        match self.0.get(key) {
            None | Some(Value::Null) => Ok(false),
            Some(Value::Bool(flag)) => Ok(*flag),
            Some(_) => Err(format!("{key} must be true or false")),
        }
    }

    fn base64(&self) -> Result<bool, String> {
        match self.optional_string("encoding", 16)?.as_deref() {
            None | Some("utf8") => Ok(false),
            Some("base64") => Ok(true),
            Some(_) => Err("encoding must be utf8 or base64".to_owned()),
        }
    }

    fn reject_unknown(&self, known: &[&str]) -> Result<(), String> {
        match self.0.keys().find(|key| !known.contains(&key.as_str())) {
            Some(key) => Err(format!("unknown argument {key}")),
            None => Ok(()),
        }
    }
}

/// Checks and converts the `arguments` of a `tools/call`.
pub fn parse(tool: Tool, arguments: Option<&Value>) -> Result<Call, String> {
    let empty = Map::new();
    let map = match arguments {
        None | Some(Value::Null) => &empty,
        Some(Value::Object(map)) => map,
        Some(_) => return Err("arguments must be an object".to_owned()),
    };
    let args = Args(map);
    let schema = tool.input_schema();
    let known: Vec<&str> = schema["properties"]
        .as_object()
        .map(|p| p.keys().map(String::as_str).collect())
        .unwrap_or_default();
    args.reject_unknown(&known)?;
    Ok(match tool {
        Tool::ListHosts => Call::ListHosts,
        Tool::ListSessions => Call::ListSessions,
        Tool::ReadTerminal => Call::ReadTerminal {
            session_id: args.non_empty("session_id", 256)?,
            max_lines: args.integer(
                "max_lines",
                DEFAULT_TERMINAL_LINES as u64,
                1,
                MAX_TERMINAL_LINES as u64,
            )? as usize,
        },
        Tool::OpenSession => Call::OpenSession {
            host_id: args.non_empty("host_id", 256)?,
        },
        Tool::RunCommand => Call::RunCommand {
            host_id: args.non_empty("host_id", 256)?,
            command: args.non_empty("command", MAX_COMMAND_CHARS)?,
            timeout_secs: args.integer(
                "timeout_secs",
                DEFAULT_TIMEOUT_SECS,
                1,
                MAX_TIMEOUT_SECS,
            )?,
        },
        Tool::SendInput => Call::SendInput {
            session_id: args.non_empty("session_id", 256)?,
            text: args.string("text", MAX_INPUT_CHARS)?,
            enter: args.boolean("enter")?,
        },
        Tool::ListFiles => Call::ListFiles {
            host_id: args.non_empty("host_id", 256)?,
            path: args
                .optional_string("path", MAX_PATH_CHARS)?
                .filter(|path| !path.is_empty())
                .unwrap_or_else(|| ".".to_owned()),
        },
        Tool::ReadFile => Call::ReadFile {
            host_id: args.non_empty("host_id", 256)?,
            path: args.non_empty("path", MAX_PATH_CHARS)?,
            base64: args.base64()?,
        },
        Tool::WriteFile => {
            use base64::Engine as _;
            let content = args.string("content", 4 * MAX_FILE_BYTES)?;
            let bytes = if args.base64()? {
                base64::engine::general_purpose::STANDARD
                    .decode(content.trim())
                    .map_err(|_| "content is not valid base64".to_owned())?
            } else {
                content.into_bytes()
            };
            if bytes.len() > MAX_FILE_BYTES {
                return Err("content is larger than 1 MiB".to_owned());
            }
            Call::WriteFile {
                host_id: args.non_empty("host_id", 256)?,
                path: args.non_empty("path", MAX_PATH_CHARS)?,
                content: bytes,
            }
        }
        Tool::ServerStatus => Call::ServerStatus {
            host_id: args.non_empty("host_id", 256)?,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_order_and_names_are_fixed() {
        let names: Vec<&str> = ALL.iter().map(|t| t.name()).collect();
        assert_eq!(
            names,
            [
                "list_hosts",
                "list_sessions",
                "read_terminal",
                "open_session",
                "run_command",
                "send_input",
                "list_files",
                "read_file",
                "write_file",
                "server_status"
            ]
        );
        assert_eq!(definitions(), definitions(), "deterministic");
        for tool in ALL {
            assert_eq!(Tool::from_name(tool.name()), Some(tool));
        }
    }

    #[test]
    fn every_schema_is_a_closed_object_whose_required_keys_exist() {
        for tool in ALL {
            let schema = tool.input_schema();
            assert_eq!(schema["type"], "object", "{}", tool.name());
            assert_eq!(schema["additionalProperties"], false);
            let properties = schema["properties"].as_object().unwrap();
            for key in schema["required"].as_array().unwrap() {
                assert!(
                    properties.contains_key(key.as_str().unwrap()),
                    "{}",
                    tool.name()
                );
            }
            for (key, value) in properties {
                assert!(value["type"].is_string(), "{} {key}", tool.name());
            }
            let definition = tool.definition();
            assert!(definition["description"].as_str().unwrap().len() > 20);
            assert_eq!(definition["annotations"]["readOnlyHint"], !tool.is_act());
        }
    }

    #[test]
    fn act_tools_are_exactly_the_four() {
        let act: Vec<&str> = ALL
            .iter()
            .filter(|t| t.is_act())
            .map(|t| t.name())
            .collect();
        assert_eq!(
            act,
            ["open_session", "run_command", "send_input", "write_file"]
        );
    }

    #[test]
    fn arguments_are_checked() {
        let bad = |tool, args: Value| parse(tool, Some(&args)).unwrap_err();
        assert!(bad(Tool::RunCommand, json!({"host_id": "h"})).contains("command is required"));
        assert!(bad(
            Tool::RunCommand,
            json!({"host_id": "h", "command": "x", "timeout_secs": 301})
        )
        .contains("timeout_secs"));
        assert!(bad(
            Tool::ReadTerminal,
            json!({"session_id": "s", "max_lines": 2001})
        )
        .contains("max_lines"));
        assert!(bad(
            Tool::ReadTerminal,
            json!({"session_id": "s", "max_lines": 0})
        )
        .contains("max_lines"));
        assert!(bad(Tool::SendInput, json!({"session_id": "s", "text": 5})).contains("string"));
        assert!(bad(Tool::ListHosts, json!({"x": 1})).contains("unknown argument"));
        assert!(bad(
            Tool::ReadFile,
            json!({"host_id": "h", "path": "p", "encoding": "rot13"})
        )
        .contains("encoding"));
        assert!(bad(
            Tool::WriteFile,
            json!({"host_id": "h", "path": "p", "content": "!!", "encoding": "base64"})
        )
        .contains("base64"));
        assert!(parse(Tool::ListHosts, Some(&json!([]))).is_err());
        assert_eq!(
            parse(Tool::ReadTerminal, Some(&json!({"session_id": "s"}))).unwrap(),
            Call::ReadTerminal {
                session_id: "s".into(),
                max_lines: 200
            }
        );
        assert_eq!(
            parse(Tool::ListFiles, Some(&json!({"host_id": "h"}))).unwrap(),
            Call::ListFiles {
                host_id: "h".into(),
                path: ".".into()
            }
        );
        assert_eq!(
            parse(
                Tool::SendInput,
                Some(&json!({"session_id": "s", "text": "ls"}))
            )
            .unwrap(),
            Call::SendInput {
                session_id: "s".into(),
                text: "ls".into(),
                enter: false
            }
        );
        let big = "x".repeat(MAX_FILE_BYTES + 1);
        assert!(bad(
            Tool::WriteFile,
            json!({"host_id": "h", "path": "p", "content": big})
        )
        .contains("1 MiB"));
    }
}
