#include "devbox/contract.hpp"
#include "devbox/computer_x11.hpp"
#include "devbox/isolation.hpp"
#include "devbox/research.hpp"
#include "devbox/wsl.hpp"
#include "tool_registry.hpp"
#include <algorithm>
#include <cmath>
#include <map>
#include <re2/re2.h>
namespace devbox {
namespace {
const std::set<std::string> agent_names{
    "devbox_capabilities", "devbox_file_state", "devbox_write_file_atomic", "devbox_job_submit",
    "devbox_job_list",     "devbox_task_get",   "devbox_task_put",          "devbox_task_list"};
std::string render(std::string text, const Config& config, const std::string& name, bool description) {
    text = replace_all(text, "__DEVBOX_WORKSPACE__", path_text(config.devbox_workspace_path));
    text = replace_all(text, "__HOST_WORKDIR__", path_text(config.host_default_workdir));
    text = replace_all(text, "__DEVBOX_USER__", config.devbox_default_user);
    if (agent_names.contains(name))
        text = replace_all(text, "Rust", "C++");
    if (config.runtime_mode == RuntimeMode::host) {
        text = replace_all(text, "Windows Host Devbox", config.platform.display_name + " Host Devbox");
        text = replace_all(text, "Windows host devbox", config.platform.display_name + " host devbox");
    }
    const std::set<std::string> dynamic{"host_status",
                                        "windows_host_status",
                                        "host_capture_display",
                                        "host_capture_window",
                                        "host_capture_program",
                                        "windows_host_capture_display",
                                        "windows_host_capture_program",
                                        "host_exec",
                                        "windows_host_exec",
                                        "host_run_program",
                                        "windows_host_run_program"};
    if (!config.platform.is_windows && dynamic.contains(name)) {
        if (name == "host_exec" && description)
            return "Use this when you explicitly need native " + lower(config.platform.display_name) +
                   " host tooling rather than the " + config.runtime_label() +
                   ", such as shell automation, git, node, python, or other host commands.";
        text = replace_all(text, "Windows PowerShell", config.platform.display_name + " Host Shell");
        text = replace_all(text, "Windows Host", config.platform.display_name + " Host");
        text = replace_all(text, "windows host", lower(config.platform.display_name) + " host");
    }
    return text;
}
bool type_matches(const Json& value, std::string_view type) {
    if (type == "null")
        return value.is_null();
    if (type == "string")
        return value.is_string();
    if (type == "integer")
        return value.is_number_integer();
    if (type == "number")
        return value.is_number();
    if (type == "boolean")
        return value.is_boolean();
    if (type == "array")
        return value.is_array();
    if (type == "object")
        return value.is_object();
    return true;
}
std::string parameter_type(const Json& schema) {
    const auto types = schema.value("type", Json("object"));
    auto type = types.is_string() ? types.get<std::string>() : std::string("object");
    if (types.is_array())
        for (const auto& item : types)
            if (item != "null") {
                type = item.get<std::string>();
                break;
            }
    if (type == "number")
        return "f64";
    if (type == "integer") {
        const auto format = json_string(schema, "format");
        return format == "uint32" ? "u32" : format == "int64" ? "i64" : "u64";
    }
    if (type == "boolean")
        return "a boolean";
    if (type == "string")
        return "a string";
    if (type == "array")
        return "a sequence";
    return "a map";
}
std::string unexpected_value(const Json& value) {
    if (value.is_string())
        return "string " + value.dump();
    if (value.is_boolean())
        return "boolean `" + value.dump() + "`";
    if (value.is_number())
        return std::string(value.is_number_integer() ? "integer `" : "floating point `") + value.dump() + "`";
    if (value.is_array())
        return "sequence";
    if (value.is_null())
        return "null";
    return "map";
}
void validate(const Json& value, const Json& schema, const Json& root, const std::string& path,
              unsigned depth = 0) {
    if (depth > 64)
        throw Error(path + ": schema nesting limit exceeded");
    if (schema.is_boolean()) {
        if (!schema.get<bool>())
            throw Error(path + ": value is not permitted");
        return;
    }
    if (!schema.is_object())
        return;
    if (schema.contains("$ref")) {
        auto ref = json_string(schema, "$ref");
        if (!ref.starts_with("#/"))
            throw Error("Unsupported tool schema reference");
        validate(value, root.at(Json::json_pointer(ref.substr(1))), root, path, depth + 1);
        return;
    }
    for (const auto* choice : {"anyOf", "oneOf"})
        if (schema.contains(choice)) {
            std::size_t accepted = 0;
            for (const auto& branch : schema[choice])
                try {
                    validate(value, branch, root, path, depth + 1);
                    ++accepted;
                } catch (const Error&) {
                }
            if (!accepted || (std::string_view(choice) == "oneOf" && accepted != 1))
                throw Error(path + ": value does not match allowed alternatives");
        }
    if (schema.contains("type")) {
        const auto& types = schema["type"];
        bool allowed = false;
        if (types.is_string())
            allowed = type_matches(value, types.get<std::string>());
        else
            for (const auto& type : types)
                allowed = allowed || type_matches(value, type.get<std::string>());
        if (!allowed)
            throw ParameterError("failed to deserialize parameters: invalid type: " +
                                 unexpected_value(value) + ", expected " + parameter_type(schema));
    }
    if (schema.contains("enum") &&
        std::find(schema["enum"].begin(), schema["enum"].end(), value) == schema["enum"].end())
        throw Error(path + ": value is not in the allowed enum");
    if (value.is_number()) {
        const auto number = value.get<double>();
        if (!std::isfinite(number) ||
            (schema.contains("minimum") && number < schema["minimum"].get<double>()) ||
            (schema.contains("maximum") && number > schema["maximum"].get<double>()))
            throw Error(path + ": number is outside the allowed range");
    }
    if (value.is_string()) {
        const auto& text = value.get_ref<const std::string&>();
        std::size_t length = 0;
        for (unsigned char ch : text)
            if ((ch & 0xc0) != 0x80)
                ++length;
        if ((schema.contains("minLength") && length < json_uint(schema, "minLength")) ||
            (schema.contains("maxLength") && length > json_uint(schema, "maxLength")))
            throw Error(path + ": string length is outside the allowed range");
        if (schema.contains("pattern") && !RE2::PartialMatch(text, RE2(json_string(schema, "pattern"))))
            throw Error(path + ": string does not match the required pattern");
    }
    if (value.is_array()) {
        if ((schema.contains("minItems") && value.size() < json_uint(schema, "minItems")) ||
            (schema.contains("maxItems") && value.size() > json_uint(schema, "maxItems")))
            throw Error(path + ": array length is outside the allowed range");
        if (schema.contains("items"))
            for (const auto& item : value)
                validate(item, schema["items"], root, path + "[]", depth + 1);
    }
    if (value.is_object()) {
        for (const auto& key : schema.value("required", Json::array()))
            if (!value.contains(key.get<std::string>()))
                throw ParameterError("failed to deserialize parameters: missing field `" +
                                     key.get<std::string>() + "`");
        const auto properties = schema.value("properties", Json::object());
        for (auto it = value.begin(); it != value.end(); ++it) {
            if (properties.contains(it.key()))
                validate(it.value(), properties[it.key()], root, path + "." + it.key(), depth + 1);
            else if (schema.contains("additionalProperties"))
                validate(it.value(), schema["additionalProperties"], root, path + "." + it.key(), depth + 1);
        }
    }
}
} // namespace
const Json& tool_registry() {
    static const Json registry = Json::parse(std::string_view(
        reinterpret_cast<const char*>(embedded_tool_registry), sizeof(embedded_tool_registry)));
    return registry;
}
const Json& tool_policy(std::string_view name) {
    static const auto index = [] {
        std::map<std::string, const Json*, std::less<>> value;
        for (const auto& entry : tool_registry()["tools"])
            value.emplace(json_string(entry, "name"), &entry);
        return value;
    }();
    static const Json absent;
    const auto found = index.find(name);
    return found == index.end() ? absent : *found->second;
}
Json capability_manifest(const Config& config) {
    Json result = Json::array();
    for (const auto& entry : tool_registry()["tools"]) {
        Json capability;
        for (const auto* key : {"name", "scope", "alias_of", "broker", "platforms", "runtime_profiles"})
            capability[key] = entry[key];
        const auto platforms = json_strings(entry, "platforms");
        const auto profiles = json_strings(entry, "runtime_profiles");
        const bool supported =
            std::find(platforms.begin(), platforms.end(), config.platform.id) != platforms.end() &&
            std::find(profiles.begin(), profiles.end(), config.runtime_name()) != profiles.end();
        capability["support_state"] =
            !supported ? "unsupported"
            : (json_string(entry, "scope") == "mcp:host:exec" && !config.host_exec_enabled)
                ? "permission_denied"
                : "available";
        capability["readonly_hint_is_sandbox"] = false;
        result.push_back(std::move(capability));
    }
    return result;
}
ToolContract::ToolContract(const Config& config) {
    tools_ = Json::array();
    for (const auto& entry : tool_registry()["tools"]) {
        const auto& schemas = entry["schemas"];
        tools_.push_back(schemas.contains("all") ? schemas["all"] : schemas[config.runtime_name()]);
    }
    for (auto& tool : tools_) {
        const auto name = json_string(tool, "name");
        for (const auto* field : {"description", "title"})
            if (tool.contains(field))
                tool[field] = render(tool[field].get<std::string>(), config, name,
                                     std::string_view(field) == "description");
        auto& properties = tool["inputSchema"]["properties"];
        auto set = [&](const char* key, const char* field, Json value) {
            if (properties.contains(key))
                properties[key][field] = std::move(value);
        };
        if (agent_names.contains(name))
            set("content_base64", "maxLength",
                std::min<std::uint64_t>(config.max_mcp_transfer_chars, max_safe_integer));
        else if (name != "devbox_browser" && name != "devbox_chrome_bridge") {
            if (name != "devbox_wsl")
                set("working_dir", "default",
                    path_text(name.starts_with("host_") || name.starts_with("windows_host_")
                                  ? config.host_default_workdir
                                  : config.devbox_workspace_path));
            set("user", "default", config.devbox_default_user);
            if (name == "devbox_list_files" || name == "devbox_search_files")
                set("path", "default", path_text(config.devbox_workspace_path));
            set("max_output_chars", "default", config.command_output_limit_chars);
            set("max_output_chars", "maximum", config.command_output_limit_chars);
            if (name != "devbox_read_text_range")
                set("max_bytes", "maximum",
                    std::min<std::uint64_t>(config.max_mcp_transfer_chars, max_safe_integer));
            set("content_max_bytes", "maximum",
                std::min<std::uint64_t>(config.max_mcp_transfer_chars, max_safe_integer));
            const double wait = std::min(85.0, config.max_wait_seconds);
            set("seconds", "maximum", wait);
            set("wait_seconds", "maximum", wait);
            if (name == "devbox_wait_for_file") {
                set("timeout_seconds", "maximum", wait);
                set("timeout_seconds", "default", std::min(60.0, wait));
            }
        }
    }
}
Json ToolContract::selected(const std::set<std::string>& implemented) const {
    Json result = Json::array();
    for (const auto& tool : tools_)
        if (implemented.contains(json_string(tool, "name")))
            result.push_back(tool);
    return result;
}
const Json& ToolContract::tool(std::string_view name) const {
    for (const auto& tool : tools_)
        if (json_string(tool, "name") == name)
            return tool;
    throw Error("Unknown tool");
}
Json ToolContract::arguments(std::string_view name, const Json& supplied) const {
    const auto& schema = tool(name)["inputSchema"];
    validate(supplied, schema, schema, "arguments");
    auto result = supplied;
    const auto& properties = schema.at("properties");
    for (auto it = properties.begin(); it != properties.end(); ++it) {
        // Omission means "inherit the open request" during a browser continuation.
        // BrowserService supplies the ordinary defaults when no continuation exists.
        if (name == "devbox_browser" && (it.key() == "screenshot" || it.key() == "include_html"))
            continue;
        if (!result.contains(it.key()) && it.value().is_object() && it.value().contains("default"))
            result[it.key()] = it.value()["default"];
    }
    return result;
}
Json ToolContract::capabilities(const Config& config, const std::set<std::string>& implemented) const {
    auto tools = selected(implemented);
    std::sort(tools.begin(), tools.end(),
              [](const Json& a, const Json& b) { return json_string(a, "name") < json_string(b, "name"); });
    Json names = Json::array();
    for (const auto& tool : tools)
        names.push_back(tool["name"]);
    return Json{{"contract_version", cpp_contract_version},
                {"implementation", "cpp"},
                {"state_backend", config.state_backend},
                {"backend_runs",
                 {{"supported", config.state_backend == "sqlite"},
                  {"operator_provider_configuration_required", true},
                  {"model_cannot_issue_grants", true},
                  {"paid_cost_default_micro_usd", 0},
                  {"unknown_outcomes_require_reconciliation", true}}},
                {"schema_sha256", sha256(tools.dump())},
                {"tools", names},
                {"tool_manifest", capability_manifest(config)},
                {"execution_profiles",
                 {{"existing_tools", "trusted_operator"},
                  {"trusted_operator_uses_host_account", true},
                  {"read_only_hints_are_os_sandbox", false},
                  {"autonomous_requires_scoped_grant", true},
                  {"autonomous_worker", isolation_capabilities()}}},
                {"artifact_uploads",
                 {{"supported", config.state_backend == "sqlite" &&
                                    config.runtime_mode == RuntimeMode::host && config.host_exec_enabled},
                  {"requires_state_backend", "sqlite"},
                  {"max_chunk_bytes", 1048576},
                  {"max_file_bytes", 1073741824},
                  {"max_active_uploads", 16},
                  {"reserved_bytes_limit", 2147483648ULL},
                  {"workspace_only", true},
                  {"chunk_replay_safe", true},
                  {"final_publish_cas", true}}},
                {"resource_classes", {"auto", "watch", "light", "heavy", "io-heavy"}},
                {"wsl", wsl_capabilities(config)},
                {"platform_availability",
                 {{"native_host_execution", config.host_exec_enabled ? "available" : "permission_denied"},
                  {"desktop_input", !(config.platform.is_windows || computer_x11_enabled()) ? "unsupported"
                                    : !config.host_exec_enabled ? "permission_denied"
                                                                : "permission_probe_on_use"},
                  {"scoped_program", isolation_capabilities()},
                  {"mobile_device_lifecycle", "not_qualified_on_physical_device"}}},
                {"web_research",
                 {{"supported", true},
                  {"keyless", true},
                  {"product_offer_view", true},
                  {"variant_options_preserved", true},
                  {"product_targets", true},
                  {"retailer_identity_deduplication", true},
                  {"upstream_cache_age_explicit", true},
                  {"standard_source_target", 100},
                  {"fast_source_target", 50},
                  {"max_concurrent_transfers", 4},
                  {"max_transfers_per_origin", 1},
                  {"partial_coverage_explicit", true},
                  {"query_coverage_explicit", true},
                  {"shared_provider_cooldown", true},
                  {"http_date_retry_after", true},
                  {"evidence_quality", true},
                  {"provider_catalog", web::discovery_provider_catalog()},
                  {"web_discovery_providers", {"duckduckgo_html", "bing_rss"}},
                  {"bing_rss_use", "personal_noncommercial"},
                  {"source_content_untrusted", true}}},
                {"computer_use",
                 {{"supported", (config.platform.is_windows || computer_x11_enabled()) &&
                                    config.runtime_mode == RuntimeMode::host && config.host_exec_enabled},
                  {"platform", config.platform.is_windows                                ? "windows-host"
                               : config.platform.is_linux && !config.platform.is_android ? "linux-x11"
                                                                                         : "unsupported"},
                  {"input_capacity", 1},
                  {"observation_ttl_seconds", 180},
                  {"max_observations", 32},
                  {"max_action_duration_ms", 5000},
                  {"drag_endpoints", {"x", "y", "end_x", "end_y"}},
                  {"max_drag_points", 256},
                  {"drag_interpolation_default", true},
                  {"drag_timing_ms", {"hold_ms", "duration_ms", "drop_ms"}},
                  {"click_hold_ms", true},
                  {"max_key_sequence_segments", 32},
                  {"max_key_sequence_duration_ms", 5000},
                  {"linux_type_work_budget", 1024},
                  {"linux_unmapped_symbol_work_units", 11},
                  {"scroll_unit", "wheel_notches"},
                  {"scroll_max_notches_per_axis", 20},
                  {"scroll_target", "point_inside_scrollable_content_in_returned_image"},
                  {"scroll_content_movement_requires_observation", true},
                  {"coordinate_space", "returned_image_pixels"}}},
                {"limits",
                 {{"response_max_bytes", config.mcp_response_max_bytes},
                  {"response_budget_bytes", config.mcp_response_budget_bytes},
                  {"request_budget_bytes", config.mcp_request_budget_bytes},
                  {"json_object_fields", 4096},
                  {"json_nodes", 131072},
                  {"json_depth", 128},
                  {"execution", config.exec_max_concurrent},
                  {"reserved_interactive", config.exec_reserved_interactive},
                  {"heavy_capacity", config.exec_heavy_capacity},
                  {"memory_reservation_capacity_bytes", config.exec_memory_capacity_bytes},
                  {"gpu_reservation_capacity_bytes", config.exec_gpu_capacity_bytes},
                  {"disk_reservation_capacity_bytes", config.exec_disk_capacity_bytes},
                  {"resource_reservation_scope", "declared_requests_only; zero_capacity_disables_dimension"},
                  {"watch_capacity", config.watch_max_concurrent},
                  {"active_runners", config.job_max_active},
                  {"runners_per_task", config.job_max_per_task},
                  {"operation_receipts", config.job_max_operations},
                  {"task_state_bytes", 65536}}},
                {"build", build_snapshot()}};
}
} // namespace devbox
