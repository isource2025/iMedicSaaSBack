# Jitsi autohospedado en Railway (teleconsulta)

Servidor de video propio para la teleconsulta, sin el corte de 5 minutos de meet.jit.si y sin cuentas de terceros. El back firma un JWT por sala; Jitsi rechaza cualquier conexión sin ese token.

## Arquitectura

Template de Railway `jitsi-template` (imágenes `ghcr.io/jitsi/*:stable-11248`) más la configuración JWT que aplica `desplegar.sh`:

| Servicio | Rol | RAM |
| --- | --- | --- |
| web | UI de Jitsi en `https://<dominio>.up.railway.app` (puerto 8000) | 512 MB |
| prosody | XMPP; valida el JWT y asigna moderador según `context.user.moderator` (`token_affiliation`) | 512 MB |
| jicofo | Coordina la conferencia; sin auto-owner (el paciente nunca queda como moderador) | 512 MB |
| jvb | Puente de video, solo red privada | 2 GB |
| coturn | TURN sobre TCP vía TCP proxy de Railway | 256 MB |

Railway no expone UDP: todo el audio/video pasa por coturn (TCP) y llega a jvb por la red privada. Costo estimado: USD 10–25/mes con uso liviano, más el ancho de banda del relay.

## Desplegar

```bash
npm i -g @railway/cli
railway login            # o export RAILWAY_API_TOKEN=...
./deploy/jitsi-railway/desplegar.sh
```

Al terminar imprime las tres variables para el back:

```
TELECONSULTA_JITSI_DOMAIN=<dominio web>
TELECONSULTA_JITSI_JWT_APP_ID=imedic-teleconsulta
TELECONSULTA_JITSI_JWT_SECRET=<secreto generado>
```

Si el back también corre en Railway, `BACK_PROJECT_ID=... BACK_SERVICE=... ./desplegar.sh` se las carga directamente. Para la transcripción el back necesita además `GROQ_API_KEY`.

## Verificar

1. En la agenda, sobre un turno: «Iniciar teleconsulta». El profesional entra con la insignia «M» (moderador).
2. Abrir el link del paciente en otro dispositivo/red (por ejemplo, datos móviles): entra como participante y ambos se ven y escuchan.
3. Abrir `https://<dominio web>/cualquier-sala` sin token: debe fallar la conexión.

## Problemas comunes

- **Sin audio/video**: revisar que coturn tenga el TCP proxy (Settings → Networking, puerto 3478) y que en prosody `TURN_HOST`/`TURN_PORT` sean referencias `${{coturn.RAILWAY_TCP_PROXY_DOMAIN}}`/`${{coturn.RAILWAY_TCP_PROXY_PORT}}`.
- **«Conexión fallida» con token**: `JWT_APP_ID`/`JWT_APP_SECRET` de prosody deben ser idénticos a `TELECONSULTA_JITSI_JWT_APP_ID`/`TELECONSULTA_JITSI_JWT_SECRET` del back.
- **jvb reinicia en bucle**: OOM; el servicio necesita 2 GB (`VIDEOBRIDGE_MAX_MEMORY=1792m`).
- **El paciente aparece como moderador**: en jicofo deben estar `JICOFO_ENABLE_AUTH=0` y `ENABLE_AUTO_OWNER=0`, y en prosody `XMPP_MUC_MODULES=token_affiliation`.
