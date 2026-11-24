import { readFileSync } from 'fs';
import { checkServerIdentity, PeerCertificate } from 'tls';

type SslBaseDatos = false | {
  rejectUnauthorized: boolean;
  ca?: string;
  checkServerIdentity?: (host: string, cert: PeerCertificate) => Error | undefined;
};

/**
 * Cifrado (TLS) de la conexión a PostgreSQL, según el .env:
 *
 *   DB_SSL=false          sin cifrar.
 *   DB_SSL=true           cifrada, sin validar el certificado del servidor.
 *   DB_SSL=true y
 *   DB_SSL_CA=/ruta/ca.crt  cifrada y validando que el servidor sea el
 *                         verdadero con el certificado de esa autoridad.
 *
 * Sin DB_SSL se usa `porDefecto` (cifrado sin validar en STAGE=prod, como
 * hasta ahora).
 */
export function sslBaseDatos(porDefecto = false): SslBaseDatos {
  const valor = process.env.DB_SSL?.trim().toLowerCase();
  const activo = valor ? valor === 'true' : porDefecto;
  if (!activo) return false;

  const rutaCa = process.env.DB_SSL_CA?.trim();
  if (!rutaCa) return { rejectUnauthorized: false };

  // pg no manda el nombre del servidor cuando DB_HOST es una IP, y entonces
  // Node compara el certificado contra "localhost". Se valida contra DB_HOST.
  const host = process.env.DB_HOST?.trim() || 'localhost';
  return {
    ca: readFileSync(rutaCa, 'utf8'),
    rejectUnauthorized: true,
    checkServerIdentity: (_host, cert) => checkServerIdentity(host, cert),
  };
}
