import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 17.12: SFTP client (ssh2 has optional native parts) stays a plain Node require
  serverExternalPackages: ["ssh2", "ssh2-sftp-client"],
};

export default nextConfig;
