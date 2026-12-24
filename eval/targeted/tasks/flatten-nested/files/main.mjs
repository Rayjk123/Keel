import { cfg } from "./config.mjs";
import { flatten } from "./flatten.mjs";

const flat = flatten(cfg);
for (const [k, v] of Object.entries(flat)) console.log(`${k}: ${JSON.stringify(v)}`);
// server.host: "localhost"
// server.port: 8080
// server.tls.enabled: false
// server.tls.cert: "/etc/cert.pem"
// db.host: "db.local"
// db.port: 5432
// tags: ["web","api"]
