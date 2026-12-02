#!/usr/bin/env bash
# Despliega Jitsi autohospedado en Railway para la teleconsulta de iMedic.
#
# Base: template "jitsi-template" (web, prosody, jicofo, jvb, coturn). Railway no
# expone UDP, así que todo el medio va por TURN sobre TCP (coturn) y salta a jvb
# por la red privada. Encima del template se aplica autenticación JWT:
#   - sin token firmado por el back no se entra a ninguna sala;
#   - moderador solo quien trae context.user.moderator=true (el profesional);
#     el paciente entra como participante aunque llegue primero.
#
# Requisitos: railway CLI (npm i -g @railway/cli) autenticado con `railway login`
# o RAILWAY_API_TOKEN, y openssl.
#
# Variables opcionales:
#   PROYECTO            nombre del proyecto nuevo (default imedic-jitsi)
#   RAILWAY_PROJECT_ID  usar un proyecto existente en vez de crear uno
#   JWT_APP_ID          default imedic-teleconsulta
#   JWT_APP_SECRET      default: se genera (openssl rand -hex 32)
#   BACK_PROJECT_ID + BACK_SERVICE   si el back corre en Railway, se le cargan
#                                    las TELECONSULTA_* directamente
#   BACK_ENVIRONMENT    entorno del back (default production)
set -euo pipefail

RAILWAY="${RAILWAY:-railway}"
PROYECTO="${PROYECTO:-imedic-jitsi}"
JWT_APP_ID="${JWT_APP_ID:-imedic-teleconsulta}"
JWT_APP_SECRET="${JWT_APP_SECRET:-$(openssl rand -hex 32)}"

log() { printf '\n==> %s\n' "$*"; }

if [ -n "${RAILWAY_PROJECT_ID:-}" ]; then
	log "Vinculando proyecto existente $RAILWAY_PROJECT_ID"
	"$RAILWAY" link --project "$RAILWAY_PROJECT_ID"
else
	log "Creando proyecto $PROYECTO"
	"$RAILWAY" init --name "$PROYECTO"
fi

log "Provisionando template jitsi-template (5 servicios, ~3.8 GB RAM)"
"$RAILWAY" deploy --template jitsi-template

log "Esperando a que existan los servicios"
for svc in web prosody jicofo jvb coturn; do
	for _ in $(seq 1 60); do
		"$RAILWAY" variable list --service "$svc" --kv >/dev/null 2>&1 && break
		sleep 5
	done
	"$RAILWAY" variable list --service "$svc" --kv >/dev/null || { echo "No aparece el servicio $svc" >&2; exit 1; }
done

log "prosody: autenticación JWT"
"$RAILWAY" variable set --service prosody --skip-deploys \
	ENABLE_AUTH=1 AUTH_TYPE=jwt ENABLE_GUESTS=0 JWT_ALLOW_EMPTY=0 \
	JWT_APP_ID="$JWT_APP_ID" XMPP_MUC_MODULES=token_affiliation
printf %s "$JWT_APP_SECRET" | "$RAILWAY" variable set JWT_APP_SECRET --stdin --service prosody --skip-deploys

# jicofo con su propia auth activa promueve a OWNER a todo usuario autenticado;
# el rol lo decide prosody (token_affiliation) a partir del claim del JWT.
log "jicofo: sin auto-owner, rol según el token"
"$RAILWAY" variable set --service jicofo --skip-deploys \
	ENABLE_AUTH=1 AUTH_TYPE=jwt JICOFO_ENABLE_AUTH=0 ENABLE_AUTO_OWNER=0

log "web: sin invitados ni página de inicio"
"$RAILWAY" variable set --service web \
	ENABLE_AUTH=1 AUTH_TYPE=jwt ENABLE_GUESTS=0 ENABLE_WELCOME_PAGE=0 ENABLE_PREJOIN_PAGE=1

log "Redeploy de prosody y jicofo con la configuración nueva"
"$RAILWAY" deployment redeploy --service prosody --yes
"$RAILWAY" deployment redeploy --service jicofo --yes

DOMINIO="$("$RAILWAY" variable list --service web --kv | sed -n 's/^RAILWAY_PUBLIC_DOMAIN=//p' | tr -d '\r')"
[ -n "$DOMINIO" ] || { echo "web no tiene dominio público; generalo con: $RAILWAY domain --service web --port 8000" >&2; exit 1; }

if [ -n "${BACK_PROJECT_ID:-}" ] && [ -n "${BACK_SERVICE:-}" ]; then
	log "Cargando variables en el back ($BACK_SERVICE)"
	"$RAILWAY" variable set --project "$BACK_PROJECT_ID" --environment "${BACK_ENVIRONMENT:-production}" --service "$BACK_SERVICE" --skip-deploys \
		TELECONSULTA_JITSI_DOMAIN="$DOMINIO" TELECONSULTA_JITSI_JWT_APP_ID="$JWT_APP_ID"
	printf %s "$JWT_APP_SECRET" | "$RAILWAY" variable set TELECONSULTA_JITSI_JWT_SECRET --stdin \
		--project "$BACK_PROJECT_ID" --environment "${BACK_ENVIRONMENT:-production}" --service "$BACK_SERVICE"
	log "Listo. Jitsi en https://$DOMINIO y el back ya apunta ahí."
else
	log "Listo. Jitsi en https://$DOMINIO"
	cat <<EOF

Cargá estas variables en el back (Render/Railway) y redeployá:

  TELECONSULTA_JITSI_DOMAIN=$DOMINIO
  TELECONSULTA_JITSI_JWT_APP_ID=$JWT_APP_ID
  TELECONSULTA_JITSI_JWT_SECRET=$JWT_APP_SECRET

Guardá el secreto en un gestor: es la llave para entrar a cualquier sala.
EOF
fi
