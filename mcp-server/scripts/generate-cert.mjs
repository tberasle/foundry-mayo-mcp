#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const configDir = path.join(os.homedir(), ".foundry-mayo-mcp");
const certsDir = path.join(configDir, "certs");
const configFile = path.join(configDir, "config.json");

fs.mkdirSync(certsDir, { recursive: true });
const certPath = path.join(certsDir, "localhost.pem");
const keyPath = path.join(certsDir, "localhost-key.pem");

console.log("Generating localhost TLS certificate for optional wss://127.0.0.1:31415...");

try {
  // Prefer mkcert if installed (automatically trusted by Chrome!)
  execFileSync("mkcert", ["-cert-file", certPath, "-key-file", keyPath, "127.0.0.1", "localhost"], {
    stdio: "inherit"
  });
  console.log("\nCreated locally-trusted cert via mkcert.");
} catch {
  try {
    // Fallback to openssl self-signed cert
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "365",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1,DNS:localhost"
      ],
      { stdio: "inherit" }
    );
    console.log("\nCreated self-signed cert via openssl.");
    console.log(
      "Note: If using a self-signed cert in Chrome, visit https://127.0.0.1:31415 once and accept the cert, or install mkcert."
    );
  } catch {
    console.error(
      "Neither 'mkcert' nor 'openssl' was found in PATH. Install mkcert (recommended) or openssl, then re-run 'npm run generate-cert'."
    );
    process.exit(1);
  }
}

let config = {};
if (fs.existsSync(configFile)) {
  config = JSON.parse(fs.readFileSync(configFile, "utf8"));
}
config.tlsCert = certPath;
config.tlsKey = keyPath;
fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });

console.log(`\nUpdated ${configFile} with tlsCert and tlsKey.`);
console.log("Change Foundry Module Setting 'Bridge URL' to: wss://127.0.0.1:31415");
