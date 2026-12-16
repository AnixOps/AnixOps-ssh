//! Host list commands. The frontend only ever sees display data; launching a
//! session goes back through `easyssh-core`, which validates every argument.
//!
//! With the daemon connected, hosts live there (one source of truth for every
//! window and process): these commands read and write through `hosts.*`, and
//! the daemon announces changes with `hosts.changed`. Without a daemon
//! connection they read and write the SQLite database directly (the same one
//! the daemon owns, opened with the same migration), as before.

use crate::daemon::DaemonState;
use easyssh_core::security::{validate_alias, validate_connection};
use easyssh_core::{
    scan_default_ssh_config, AppConfig, ConfigStore, Connection, ConnectionTarget,
    EnginePreference, ExternalTerminal, Group, HostEnvironment, OpenSsh, ProxySettings,
    SerialFlowControl, SerialParity, SerialSettings, SshInvocation,
};
use easyssh_store::{open_app_store_with, Store};
use easysshd::link::{Link, LinkError};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::State;

/// Hosts discovered in `~/.ssh/config` have no saved record, so their id is
/// derived from the alias instead.
const SSH_CONFIG_ID_PREFIX: &str = "ssh-config:";

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HostSource {
    Saved,
    SshConfig,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostView {
    pub id: String,
    pub name: String,
    /// Human-readable destination, e.g. `root@10.0.0.5:2222` or an alias.
    pub target: String,
    /// The equivalent `ssh` command line, for copying.
    pub command: String,
    pub group_id: Option<String>,
    pub tags: Vec<String>,
    pub favorite: bool,
    pub color: Option<String>,
    /// `production`, `staging`, `testing`, `development`; `None` is unmarked.
    pub environment: Option<HostEnvironment>,
    pub source: HostSource,
    /// The editable values, for the host editor.
    pub fields: HostFields,
}

/// The settings of a serial host as the editor shows them.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SerialFields {
    pub port: String,
    pub baud: u32,
    pub data_bits: u8,
    pub parity: SerialParity,
    pub stop_bits: u8,
    pub flow_control: SerialFlowControl,
}

impl From<&SerialSettings> for SerialFields {
    fn from(settings: &SerialSettings) -> Self {
        Self {
            port: settings.port.clone(),
            baud: settings.baud,
            data_bits: settings.data_bits,
            parity: settings.parity,
            stop_bits: settings.stop_bits,
            flow_control: settings.flow_control,
        }
    }
}

impl SerialFields {
    fn settings(&self) -> SerialSettings {
        SerialSettings {
            port: self.port.trim().to_owned(),
            baud: self.baud,
            data_bits: self.data_bits,
            parity: self.parity,
            stop_bits: self.stop_bits,
            flow_control: self.flow_control,
        }
    }
}

/// Connection settings as the host editor shows and returns them.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostFields {
    /// Set for a `~/.ssh/config` alias; the endpoint fields are then unused.
    pub alias: Option<String>,
    pub hostname: String,
    pub username: Option<String>,
    pub port: u16,
    pub proxy_jump: Option<String>,
    pub notes: String,
    /// Per-host engine override; `None` follows the global setting.
    #[serde(default)]
    pub engine: Option<EnginePreference>,
    /// Opt-in shell integration for terminals on this host.
    #[serde(default)]
    pub shell_integration: bool,
    /// X11 forwarding (`ssh -X`); the host then runs on OpenSSH.
    #[serde(default)]
    pub forward_x11: bool,
    /// The outbound proxy of the first hop; `None` connects directly. Its
    /// password is a saved secret (`secrets_set`), not part of the host.
    #[serde(default)]
    pub proxy: Option<ProxySettings>,
    /// Set for a serial port; the SSH fields are then unused.
    #[serde(default)]
    pub serial: Option<SerialFields>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupView {
    pub id: String,
    pub name: String,
    pub color: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostsSnapshot {
    pub hosts: Vec<HostView>,
    pub groups: Vec<GroupView>,
    pub warnings: Vec<String>,
}

impl HostView {
    fn saved(connection: &Connection) -> Self {
        Self {
            id: connection.id.clone(),
            name: connection.name.clone(),
            target: display_target(&connection.target),
            command: display_command(&connection.target),
            group_id: connection.group_id.clone(),
            tags: connection.tags.clone(),
            favorite: connection.favorite,
            color: connection.color.clone(),
            environment: connection.environment,
            source: HostSource::Saved,
            fields: fields_of(connection),
        }
    }

    fn ssh_config(alias: &str) -> Self {
        let target = ConnectionTarget::Alias {
            alias: alias.to_owned(),
        };
        Self {
            id: format!("{SSH_CONFIG_ID_PREFIX}{alias}"),
            name: alias.to_owned(),
            target: display_target(&target),
            command: display_command(&target),
            group_id: None,
            tags: Vec::new(),
            favorite: false,
            color: None,
            environment: None,
            source: HostSource::SshConfig,
            fields: HostFields {
                alias: Some(alias.to_owned()),
                port: 22,
                ..HostFields::default()
            },
        }
    }
}

fn fields_of(connection: &Connection) -> HostFields {
    let mut fields = HostFields {
        proxy_jump: connection.proxy_jump.clone(),
        notes: connection.notes.clone(),
        engine: connection.engine,
        shell_integration: connection.shell_integration,
        forward_x11: connection.forward_x11,
        proxy: connection.proxy.clone(),
        port: 22,
        ..HostFields::default()
    };
    match &connection.target {
        ConnectionTarget::Alias { alias } => fields.alias = Some(alias.clone()),
        ConnectionTarget::Endpoint {
            hostname,
            username,
            port,
        } => {
            fields.hostname = hostname.clone();
            fields.username = username.clone();
            fields.port = *port;
        }
        ConnectionTarget::Serial(settings) => fields.serial = Some(settings.into()),
    }
    fields
}

/// What the host editor submits. `id` is a saved host's id, a
/// `~/.ssh/config` host's derived id (saved as a new host), or `None`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInput {
    pub id: Option<String>,
    pub name: String,
    pub group: Option<String>,
    pub tags: Vec<String>,
    pub favorite: bool,
    pub color: Option<String>,
    #[serde(default)]
    pub environment: Option<HostEnvironment>,
    pub fields: HostFields,
}

fn trimmed(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

/// Finds a group by name, ignoring case, or creates it.
fn group_for(config: &mut AppConfig, name: Option<&str>) -> Option<String> {
    let name = trimmed(name)?;
    if let Some(group) = config
        .groups
        .iter()
        .find(|group| group.name.eq_ignore_ascii_case(&name))
    {
        return Some(group.id.clone());
    }
    let id = uuid::Uuid::new_v4().to_string();
    config.groups.push(Group {
        id: id.clone(),
        name,
        color: None,
        parent_id: None,
    });
    Some(id)
}

/// Applies the editor's values to `connection` and validates the result.
fn apply(
    connection: &mut Connection,
    input: &HostInput,
    group_id: Option<String>,
) -> Result<(), String> {
    let fields = &input.fields;
    connection.name = input.name.trim().to_owned();
    connection.target = match (&fields.serial, trimmed(fields.alias.as_deref())) {
        (Some(serial), _) => ConnectionTarget::Serial(serial.settings()),
        (None, Some(alias)) => ConnectionTarget::Alias { alias },
        (None, None) => ConnectionTarget::Endpoint {
            hostname: fields.hostname.trim().to_owned(),
            username: trimmed(fields.username.as_deref()),
            port: fields.port,
        },
    };
    connection.group_id = group_id;
    let mut tags: Vec<String> = Vec::new();
    for tag in input.tags.iter().map(|tag| tag.trim()) {
        if !tag.is_empty() && !tags.iter().any(|existing| existing == tag) {
            tags.push(tag.to_owned());
        }
    }
    connection.tags = tags;
    connection.favorite = input.favorite;
    connection.color = trimmed(input.color.as_deref());
    connection.environment = input.environment;
    connection.proxy_jump = trimmed(fields.proxy_jump.as_deref());
    connection.notes = fields.notes.trim().to_owned();
    connection.engine = fields
        .engine
        .filter(|engine| *engine != EnginePreference::Auto);
    connection.shell_integration = fields.shell_integration;
    connection.forward_x11 = fields.forward_x11;
    // A serial port has no network connection to proxy.
    connection.proxy = match (&fields.serial, &fields.proxy) {
        (None, Some(proxy)) => Some(ProxySettings {
            kind: proxy.kind,
            host: proxy.host.trim().to_owned(),
            port: proxy.port,
            username: trimmed(proxy.username.as_deref()),
        }),
        _ => None,
    };
    validate_connection(connection).map_err(|error| error.to_string())?;
    if let Some(jump) = &connection.proxy_jump {
        validate_alias(jump).map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// Opens the app database (`easyssh.db` next to the v1 JSON file), migrating
/// the v1 file on the first start. Same code the daemon runs, so the two agree.
/// Cheap enough to call per command; SQLite runs in WAL mode with a busy
/// timeout, so it may be open in the daemon at the same time.
pub(crate) fn open_store() -> Result<Store, String> {
    static WARNED: AtomicBool = AtomicBool::new(false);
    let v1 = ConfigStore::default_path().map_err(|error| error.to_string())?;
    let opened = open_app_store_with(v1.path(), crate::vault::app_vault().cipher())
        .map_err(|error| format!("cannot open the database: {error}"))?;
    if let Some(error) = &opened.migration_error {
        if !WARNED.swap(true, Ordering::Relaxed) {
            eprintln!("EasySSH: the v1 configuration was not migrated: {error}");
        }
    }
    Ok(opened.store)
}

pub(crate) fn load_config() -> Result<AppConfig, String> {
    open_store()?
        .load_app_config()
        .map_err(|error| error.to_string())
}

/// The daemon cannot be reached right now: use the database directly.
pub(crate) fn daemon_down(error: &LinkError) -> bool {
    matches!(error.code.as_str(), "unavailable" | "disconnected")
}

/// The hosts to work on, and the daemon link they came from. Through the
/// daemon only connections and groups exist (the rest of the configuration is
/// not the daemon's to hand out); without it, the whole configuration.
async fn working_config(daemon: &DaemonState) -> Result<(AppConfig, Option<Link>), String> {
    if let Some(link) = daemon.link() {
        match link.request("hosts.list", json!({})).await {
            Ok(value) => {
                let mut config = AppConfig::new();
                config.connections = serde_json::from_value(value["connections"].clone())
                    .map_err(|error| error.to_string())?;
                config.groups = serde_json::from_value(value["groups"].clone())
                    .map_err(|error| error.to_string())?;
                return Ok((config, Some(link)));
            }
            Err(error) if daemon_down(&error) => {}
            Err(error) => return Err(error.message),
        }
    }
    Ok((load_config()?, None))
}

/// Stores one changed connection (and a group created for it).
async fn commit(
    link: Option<Link>,
    connection: &Connection,
    new_group: Option<&Group>,
) -> Result<(), String> {
    let Some(link) = link else {
        return open_store()?
            .save_host(connection, new_group)
            .map_err(|error| error.to_string());
    };
    let mut payload = json!({ "connection": connection });
    if let Some(group) = new_group {
        payload["group"] = json!(group);
    }
    link.request("hosts.save", payload)
        .await
        .map(|_| ())
        .map_err(|error| error.message)
}

/// The edit applied to `config`: the stored connection and a group created
/// for it, if any.
struct Upsert {
    connection: Connection,
    new_group: Option<Group>,
}

fn upsert(config: &mut AppConfig, input: &HostInput) -> Result<Upsert, String> {
    let index = input.id.as_deref().and_then(|id| {
        config
            .connections
            .iter()
            .position(|connection| connection.id == id)
    });
    let mut connection = match index {
        Some(index) => config.connections[index].clone(),
        None => Connection::alias(input.name.trim(), "new"),
    };
    let known_groups = config.groups.len();
    let group_id = group_for(config, input.group.as_deref());
    let new_group = config.groups.get(known_groups).cloned();
    apply(&mut connection, input, group_id)?;
    connection.updated_at = chrono::Utc::now();
    match index {
        Some(index) => config.connections[index] = connection.clone(),
        None => config.connections.push(connection.clone()),
    }
    Ok(Upsert {
        connection,
        new_group,
    })
}

/// Creates or updates a host and returns its id.
#[tauri::command]
pub async fn host_save(daemon: State<'_, DaemonState>, input: HostInput) -> Result<String, String> {
    let (mut config, link) = working_config(&daemon).await?;
    let saved = upsert(&mut config, &input)?;
    commit(link, &saved.connection, saved.new_group.as_ref()).await?;
    Ok(saved.connection.id)
}

#[tauri::command]
pub async fn host_delete(daemon: State<'_, DaemonState>, id: String) -> Result<(), String> {
    if let Some(link) = daemon.link() {
        match link.request("hosts.delete", json!({ "id": id })).await {
            Ok(_) => return Ok(()),
            Err(error) if daemon_down(&error) => {}
            Err(error) => return Err(error.message),
        }
    }
    open_store()?
        .remove_host(&id)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn host_set_favorite(
    daemon: State<'_, DaemonState>,
    id: String,
    favorite: bool,
) -> Result<(), String> {
    let (mut config, link) = working_config(&daemon).await?;
    let connection = config
        .connections
        .iter_mut()
        .find(|connection| connection.id == id)
        .ok_or("only saved hosts can be favorites")?;
    connection.favorite = favorite;
    let connection = connection.clone();
    commit(link, &connection, None).await
}

fn display_target(target: &ConnectionTarget) -> String {
    match target {
        ConnectionTarget::Alias { alias } => alias.clone(),
        ConnectionTarget::Endpoint {
            hostname,
            username,
            port,
        } => {
            let user = username
                .as_deref()
                .map(|user| format!("{user}@"))
                .unwrap_or_default();
            if *port == 22 {
                format!("{user}{hostname}")
            } else {
                format!("{user}{hostname}:{port}")
            }
        }
        ConnectionTarget::Serial(serial) => {
            format!("{} · {}", serial.port, serial_framing(serial))
        }
    }
}

/// `115200 8N1`, the usual shorthand for a serial line.
fn serial_framing(serial: &SerialSettings) -> String {
    let parity = match serial.parity {
        SerialParity::None => 'N',
        SerialParity::Odd => 'O',
        SerialParity::Even => 'E',
    };
    format!(
        "{} {}{}{}",
        serial.baud, serial.data_bits, parity, serial.stop_bits
    )
}

fn display_command(target: &ConnectionTarget) -> String {
    match target {
        ConnectionTarget::Alias { alias } => format!("ssh {alias}"),
        ConnectionTarget::Endpoint {
            hostname,
            username,
            port,
        } => {
            let mut command = String::from("ssh ");
            if *port != 22 {
                command.push_str(&format!("-p {port} "));
            }
            if let Some(user) = username {
                command.push_str(&format!("{user}@"));
            }
            command.push_str(hostname);
            command
        }
        ConnectionTarget::Serial(serial) => format!("screen {} {}", serial.port, serial.baud),
    }
}

fn snapshot(config: &AppConfig, ssh_config_aliases: &[String]) -> Vec<HostView> {
    let saved_aliases: HashSet<&str> = config
        .connections
        .iter()
        .filter_map(|connection| match &connection.target {
            ConnectionTarget::Alias { alias } => Some(alias.as_str()),
            ConnectionTarget::Endpoint { .. } | ConnectionTarget::Serial(_) => None,
        })
        .collect();
    let mut hosts: Vec<HostView> = config.connections.iter().map(HostView::saved).collect();
    hosts.extend(
        ssh_config_aliases
            .iter()
            .filter(|alias| !saved_aliases.contains(alias.as_str()))
            .map(|alias| HostView::ssh_config(alias)),
    );
    hosts
}

#[tauri::command]
pub async fn load_hosts(daemon: State<'_, DaemonState>) -> Result<HostsSnapshot, String> {
    hosts_snapshot(&daemon).await
}

/// The host list the window shows; the MCP server reads it too.
pub(crate) async fn hosts_snapshot(daemon: &DaemonState) -> Result<HostsSnapshot, String> {
    let (config, _) = working_config(daemon).await?;
    let discovery = scan_default_ssh_config();
    Ok(HostsSnapshot {
        hosts: snapshot(&config, &discovery.aliases),
        groups: config
            .groups
            .iter()
            .map(|group| GroupView {
                id: group.id.clone(),
                name: group.name.clone(),
                color: group.color.clone(),
            })
            .collect(),
        warnings: discovery.warnings,
    })
}

fn resolve(config: &AppConfig, host_id: &str) -> Result<Connection, String> {
    if let Some(connection) = easyssh_core::adhoc::adhoc_connection(host_id)? {
        return Ok(connection);
    }
    if let Some(alias) = host_id.strip_prefix(SSH_CONFIG_ID_PREFIX) {
        return Ok(Connection::alias(alias, alias));
    }
    config
        .connections
        .iter()
        .find(|connection| connection.id == host_id)
        .cloned()
        .ok_or_else(|| format!("unknown host: {host_id}"))
}

/// Resolves a host id from the frontend into its saved or derived connection.
pub fn connection(host_id: &str) -> Result<Connection, String> {
    resolve(&load_config()?, host_id)
}

/// Resolves a host id from the frontend into a validated `ssh` invocation.
pub fn invocation(host_id: &str) -> Result<(Connection, SshInvocation), String> {
    let connection = connection(host_id)?;
    let invocation =
        SshInvocation::for_connection(&OpenSsh, &connection).map_err(|error| error.to_string())?;
    Ok((connection, invocation))
}

/// Opens the host in the platform terminal, as a fallback to the embedded one.
#[tauri::command]
pub fn open_external(host_id: String) -> Result<(), String> {
    let (connection, invocation) = invocation(&host_id)?;
    ExternalTerminal::launch(&connection.name, &invocation).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn endpoint(username: Option<&str>, port: u16) -> ConnectionTarget {
        ConnectionTarget::Endpoint {
            hostname: "10.0.0.5".to_owned(),
            username: username.map(str::to_owned),
            port,
        }
    }

    #[test]
    fn endpoint_display_omits_default_port() {
        assert_eq!(display_target(&endpoint(Some("root"), 22)), "root@10.0.0.5");
        assert_eq!(
            display_command(&endpoint(Some("root"), 22)),
            "ssh root@10.0.0.5"
        );
    }

    #[test]
    fn endpoint_display_keeps_custom_port() {
        assert_eq!(display_target(&endpoint(None, 2222)), "10.0.0.5:2222");
        assert_eq!(
            display_command(&endpoint(None, 2222)),
            "ssh -p 2222 10.0.0.5"
        );
    }

    #[test]
    fn ssh_config_aliases_already_saved_are_not_duplicated() {
        let mut config = AppConfig::new();
        config
            .connections
            .push(Connection::alias("Production", "prod"));
        let aliases = vec!["prod".to_owned(), "pi".to_owned()];
        let hosts = snapshot(&config, &aliases);
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].source, HostSource::Saved);
        assert_eq!(hosts[1].id, "ssh-config:pi");
        assert_eq!(hosts[1].source, HostSource::SshConfig);
    }

    #[test]
    fn ssh_config_ids_resolve_to_alias_connections() {
        let connection = resolve(&AppConfig::new(), "ssh-config:pi").unwrap();
        assert_eq!(
            connection.target,
            ConnectionTarget::Alias {
                alias: "pi".to_owned()
            }
        );
        assert!(resolve(&AppConfig::new(), "missing").is_err());
    }

    fn input(name: &str, fields: HostFields) -> HostInput {
        HostInput {
            id: None,
            name: name.to_owned(),
            group: Some(" Production ".to_owned()),
            tags: vec!["web".to_owned(), " web ".to_owned(), String::new()],
            favorite: true,
            color: Some("chart-3".to_owned()),
            environment: Some(HostEnvironment::Production),
            fields,
        }
    }

    #[test]
    fn editor_values_become_a_validated_endpoint() {
        let mut config = AppConfig::new();
        let fields = HostFields {
            hostname: " 10.0.0.5 ".to_owned(),
            username: Some(String::new()),
            port: 2222,
            ..HostFields::default()
        };
        let input = input("web-01", fields);
        let group_id = group_for(&mut config, input.group.as_deref());
        let mut connection = Connection::alias("x", "x");
        apply(&mut connection, &input, group_id.clone()).unwrap();
        assert_eq!(connection.target, endpoint(None, 2222));
        assert_eq!(connection.tags, ["web"]);
        assert_eq!(config.groups[0].name, "Production");
        assert_eq!(group_for(&mut config, Some("production")), group_id);
    }

    #[test]
    fn unsafe_editor_values_are_rejected() {
        let mut connection = Connection::alias("x", "x");
        let fields = HostFields {
            hostname: "host; rm -rf /".to_owned(),
            port: 22,
            ..HostFields::default()
        };
        assert!(apply(&mut connection, &input("bad", fields), None).is_err());
        let fields = HostFields {
            alias: Some("prod".to_owned()),
            proxy_jump: Some("-oProxyCommand=evil".to_owned()),
            ..HostFields::default()
        };
        assert!(apply(&mut connection, &input("bad", fields), None).is_err());
    }

    fn serial_fields(port: &str, baud: u32) -> HostFields {
        HostFields {
            serial: Some(SerialFields {
                port: port.to_owned(),
                baud,
                data_bits: 8,
                parity: SerialParity::None,
                stop_bits: 1,
                flow_control: SerialFlowControl::None,
            }),
            ..HostFields::default()
        }
    }

    #[test]
    fn a_serial_host_goes_through_the_editor_and_back() {
        let mut connection = Connection::alias("x", "x");
        let input = input("Console", serial_fields(" /dev/ttyUSB0 ", 9600));
        apply(&mut connection, &input, None).unwrap();
        assert_eq!(
            connection.target,
            ConnectionTarget::Serial(SerialSettings {
                baud: 9600,
                ..SerialSettings::new("/dev/ttyUSB0")
            })
        );
        let fields = fields_of(&connection);
        assert_eq!(fields.serial.unwrap().port, "/dev/ttyUSB0");
        assert_eq!(
            display_target(&connection.target),
            "/dev/ttyUSB0 · 9600 8N1"
        );
        assert_eq!(
            display_command(&connection.target),
            "screen /dev/ttyUSB0 9600"
        );
    }

    #[test]
    fn a_serial_host_with_unusable_settings_is_rejected() {
        let mut connection = Connection::alias("x", "x");
        assert!(apply(
            &mut connection,
            &input("Bad", serial_fields("COM3", 5)),
            None
        )
        .is_err());
        assert!(apply(
            &mut connection,
            &input("Bad", serial_fields("  ", 9600)),
            None
        )
        .is_err());
    }
}
