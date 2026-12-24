export const cfg = {
  server: {
    host: "localhost",
    port: 8080,
    tls: { enabled: false, cert: "/etc/cert.pem" },
  },
  db: {
    host: "db.local",
    port: 5432,
  },
  tags: ["web", "api"],
};
