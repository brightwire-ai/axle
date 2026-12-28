<?php
/**
 * In-pod Akaunting snapshot/apply interpreter. Reads a framed statement stream
 * on stdin. Database settings come from bootstrap/cache/config.php when that
 * cache file is already present, otherwise from the pod's DB_* environment.
 * This process does not bootstrap Laravel, write cache, or print credentials.
 */
error_reporting(E_ERROR);
ini_set("display_errors", "stderr");
ini_set("log_errors", "0");

function fail($code) {
    $allowed = array(
        "unclassified_tables", "missing_relation", "unsupported_pk", "unsupported_column_type",
        "binary_column_unsupported", "generated_column_unsupported", "trigger_fail_closed",
        "baseline_drift", "preservation_failed", "preservation_unproven", "cas_conflict",
        "afterimage_mismatch", "afterimage_missing", "schema_drift", "evidence_truncated",
        "source_write_refused", "read_only_violation", "missing_database_config",
        "config_cache_unreadable", "unsupported_runtime", "partial_request", "sql_failed",
    );
    $token = "sql_failed";
    foreach ($allowed as $item) {
        if ($code === $item || strpos($code, $item . ":") === 0) { $token = $code; break; }
    }
    fwrite(STDOUT, "MRD_ERR\t" . $token . "\n");
    fwrite(STDERR, "MRD_ERR\t" . $token . "\n");
    fflush(STDOUT);
    fflush(STDERR);
    exit(1);
}

function safe_code($err) {
    $msg = (string) $err->getMessage();
    if (preg_match("/Check constraint '([A-Za-z0-9_]+)'/", $msg, $m)) return $m[1];
    $tokens = array(
        "unclassified_tables", "missing_relation", "unsupported_pk", "trigger_fail_closed",
        "baseline_drift", "preservation_failed", "cas_conflict", "afterimage_mismatch",
        "schema_drift", "evidence_truncated", "binary_column_unsupported", "generated_column_unsupported",
    );
    foreach ($tokens as $token) {
        if (preg_match("/\\b" . $token . "(?::([A-Za-z0-9_:,.-]+))?/", $msg, $m)) {
            return isset($m[1]) && $m[1] !== "" ? $token . ":" . $m[1] : $token;
        }
    }
    if (stripos($msg, "READ ONLY") !== false || stripos($msg, "read-only") !== false) return "read_only_violation";
    $state = "";
    if (isset($err->errorInfo[0]) && is_string($err->errorInfo[0]) && preg_match('/^[0-9A-Z]{5}$/', $err->errorInfo[0])) {
        $state = $err->errorInfo[0];
    } elseif (is_string($err->getCode()) && preg_match('/^[0-9A-Z]{5}$/', (string) $err->getCode())) {
        $state = (string) $err->getCode();
    }
    if ($state === "25006") return "read_only_violation";
    if ($state !== "") return "sql_failed:" . $state;
    return "sql_failed";
}

function read_exact($n) {
    $buf = "";
    while (strlen($buf) < $n) {
        $chunk = fread(STDIN, $n - strlen($buf));
        if ($chunk === false || $chunk === "") fail("partial_request");
        $buf .= $chunk;
    }
    return $buf;
}

function read_line() {
    $line = "";
    while (!feof(STDIN)) {
        $c = fread(STDIN, 1);
        if ($c === false || $c === "") break;
        if ($c === "\n") return $line;
        $line .= $c;
    }
    fail("partial_request");
}

function load_db() {
    if (!extension_loaded("pdo_mysql")) fail("unsupported_runtime:php-pdo_mysql");
    $paths = array();
    $fromEnv = getenv("MRD_CONFIG_CACHE");
    if ($fromEnv) $paths[] = $fromEnv;
    $paths[] = "/var/www/html/bootstrap/cache/config.php";
    $paths[] = getcwd() . "/bootstrap/cache/config.php";
    foreach ($paths as $path) {
        if (!is_file($path)) continue;
        $cfg = include $path;
        if (!is_array($cfg)) fail("config_cache_unreadable");
        $conn = isset($cfg["database"]["connections"]["mysql"]) ? $cfg["database"]["connections"]["mysql"] : null;
        if (!is_array($conn)) fail("config_cache_unreadable");
        $host = isset($conn["host"]) ? (string) $conn["host"] : "";
        $socket = isset($conn["unix_socket"]) ? (string) $conn["unix_socket"] : "";
        if ($host === "" && $socket === "") fail("config_cache_unreadable");
        return $conn;
    }
    $host = getenv("DB_HOST");
    if ($host === false || $host === "") fail("missing_database_config");
    $password = getenv("DB_PASSWORD");
    return array(
        "host" => $host,
        "port" => getenv("DB_PORT") ?: "3306",
        "database" => getenv("DB_NAME") ?: (getenv("DB_DATABASE") ?: ""),
        "username" => getenv("DB_USERNAME") ?: "",
        "password" => $password === false ? "" : $password,
        "unix_socket" => getenv("DB_SOCKET") ?: "",
    );
}

function connect_db($conn) {
    $db = isset($conn["database"]) ? (string) $conn["database"] : "";
    if ($db === "") fail("missing_database_config");
    $socket = isset($conn["unix_socket"]) ? (string) $conn["unix_socket"] : "";
    if ($socket !== "") $dsn = "mysql:unix_socket={$socket};dbname={$db};charset=utf8mb4";
    else {
        $host = isset($conn["host"]) ? (string) $conn["host"] : "127.0.0.1";
        $port = isset($conn["port"]) ? (string) $conn["port"] : "3306";
        $dsn = "mysql:host={$host};port={$port};dbname={$db};charset=utf8mb4";
    }
    $opts = array(
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_NUM,
        PDO::ATTR_STRINGIFY_FETCHES => true,
        PDO::ATTR_EMULATE_PREPARES => true,
    );
    $ca = getenv("DB_SSL_CA") ?: getenv("MYSQL_ATTR_SSL_CA");
    if ($ca) $opts[PDO::MYSQL_ATTR_SSL_CA] = $ca;
    $verify = getenv("MYSQL_ATTR_SSL_VERIFY_SERVER_CERT");
    if ($verify !== false && $verify !== "") {
        $opts[PDO::MYSQL_ATTR_SSL_VERIFY_SERVER_CERT] = !in_array(strtolower((string) $verify), array("false", "0", "off", "no"), true);
    }
    $user = isset($conn["username"]) ? (string) $conn["username"] : "";
    $pass = isset($conn["password"]) ? (string) $conn["password"] : "";
    try {
        return new PDO($dsn, $user, $pass, $opts);
    } catch (Exception $err) {
        fail(safe_code($err));
    }
}

$header = read_line();
$parts = explode("\t", $header);
if (count($parts) !== 4 || $parts[0] !== "MRD1") fail("partial_request");
$role = $parts[1];
$mode = $parts[2];
$engine = $parts[3];
if ($engine !== "mysql") fail("unsupported_runtime:php-pdo_mysql");
if (!in_array($role, array("source", "target", "base"), true) || !in_array($mode, array("export", "apply"), true)) fail("partial_request");
if ($mode === "apply" && $role !== "target") fail("source_write_refused");
$exportMode = $mode === "export";
$write = "/\\b(insert|update|delete|drop|alter|create|grant|revoke|truncate|copy|lock|call|load|replace|handler|rename|analyze|optimize|flush|outfile|dumpfile)\\b/i";
$pdo = connect_db(load_db());
$opened = false;
try {
    if ($exportMode) {
        $pdo->exec("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        // PDO's MySQL driver drops the READ ONLY clause on START TRANSACTION.
        // The session default is what actually keeps the transaction read-only.
        $pdo->exec("SET SESSION TRANSACTION READ ONLY");
        $pdo->exec("START TRANSACTION");
        $opened = true;
    }
} catch (Exception $err) {
    fail(safe_code($err));
}
fwrite(STDOUT, "MRD_READY\n");
fflush(STDOUT);
$acc = "";
while (true) {
    $line = read_line();
    if ($line === "FINISH") break;
    if (strpos($line, "STMT\t") !== 0) fail("partial_request");
    $n = (int) substr($line, 5);
    if ((string) $n !== substr($line, 5) || $n < 0 || $n > 256 * 1024 * 1024) fail("partial_request");
    $sql = $n === 0 ? "" : read_exact($n);
    if ($exportMode && preg_match($write, $sql)) {
        try { $pdo->exec("ROLLBACK"); } catch (Exception $err) { /* connection close also rolls back */ }
        fail("source_write_refused");
    }
    $out = "";
    try {
        $st = $pdo->query($sql);
        if ($st instanceof PDOStatement) {
            while (($row = $st->fetch(PDO::FETCH_NUM)) !== false) {
                $cells = array();
                foreach ($row as $cell) $cells[] = $cell === null ? "\\N" : (string) $cell;
                $out .= implode("\t", $cells) . "\n";
            }
            $st->closeCursor();
        }
    } catch (Exception $err) {
        try { $pdo->exec("ROLLBACK"); } catch (Exception $ignored) { /* already aborted */ }
        fail(safe_code($err));
    }
    $acc .= $out;
    fwrite(STDOUT, "MRD_ROWS\t" . strlen($out) . "\n" . $out);
    fflush(STDOUT);
}
if ($opened) {
    try { $pdo->exec("COMMIT"); } catch (Exception $err) { fail(safe_code($err)); }
}
fwrite(STDOUT, "MRD_SHA\t" . hash("sha256", $acc) . "\n");
fflush(STDOUT);
exit(0);
