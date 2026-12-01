# Esquema de un artículo del manual

Cada archivo de `src/asistente/manual/` exporta un array de artículos. `manual.js` los
junta en `ARTICULOS` y arma un índice BM25 en memoria. `ejecutar.js` (`botonesDelManual`)
convierte los 2 primeros artículos accesibles en botones de navegación del chat.

## Campos

| Campo | Obligatorio | Uso real |
|---|---|---|
| `id` | sí | Único. Lo fijan los casos del test de ranking: no lo renombres. |
| `titulo` | sí | BM25 peso 3. Va al modelo. |
| `path` | sí | Ruta del front (tiene que existir en `rutasFront.js`). Abre el botón. Da ×1.2 si el usuario está en esa pantalla. Las rutas `/dashboard/beds/<n>` y `/dashboard/visita/<n>` cuentan como `/dashboard/beds`. |
| `seccion` | no | Solo para `/dashboard/beds`: id de `SECCIONES_DESDE_URL` (`seccionesUrl.ts`). Con la ficha abierta en esa sección, el artículo gana las preguntas genéricas (score ×3+1). El botón abre `/dashboard/visita/<nv>?seccion=<seccion>` y **no resalta nada**. |
| `modulo` | sí | `INTERNACION`, `ADMISION`, `TURNOS`, `ALMACEN`, `FACTURACION`, `CONFIGURACION`, `DASHBOARD`, `USUARIO`, `GENERAL`. Sirve para detectar palabras ambiguas entre módulos. |
| `comoLlegar` | sí | BM25 peso 1. Su **primer «…»** (2 a 40 caracteres) es lo que el front resalta si no hay `boton`. |
| `boton` | no | Texto de la opción a resaltar en `path`. Pisa al primer «» de `comoLlegar`. Usalo cuando ese «» no es un clickeable de la pantalla destino. |
| `query` | no | Objeto de query para el botón (ej. `{ tab: 'interconsultas' }`). Ignorado si hay `seccion`. |
| `permisos` | sí (lista, puede ser `[]`) | Códigos `MOD.SUB.ACCION` de la matriz del back. `accesible` = el usuario tiene **alguno**. Si es `false`, no hay botón y el modelo recibe los permisos. Poné primero el VER de la pantalla. `[]` = sin gate (o el gate usa un permiso que no está en la matriz). |
| `tags` | sí (≥1) | BM25 peso 3. Las que tienen espacio son **frases**: suman aparte (3 + largo si están literales en la pregunta) y deciden entre módulos cuando una palabra suelta es ambigua («ingreso»). |
| `texto` | sí | BM25 peso 1. Qué es la pantalla y qué **no** es. |
| `pasos` | no | BM25 peso 1. Solo se mandan al modelo en los 2 primeros resultados. |
| `problemas` | no | `[{ sintoma, causa }]`. `sintoma` peso 2, `causa` peso 1. `diagnosticar` los adjunta. Ambos obligatorios en cada item. |

Reutilizables: en `historiaClinica.js` existen `PERIODO` (filtro de fecha) y `AUTORIA`
(solo el autor edita/borra). Usalos en vez de copiar el texto.

## Cómo resalta el front

`resaltarOpcion(texto)` en `iMedicSaaSFront/src/app/components/Asistente/pantalla.ts`
busca, en la pantalla de destino, elementos visibles `button, a, [role=button|tab|menuitem|option],
summary, label, li, [title], [aria-label]` cuyo `textContent`, `title` o `aria-label`
(sin tildes ni mayúsculas) sea **igual** al texto, o lo contenga con hasta 30 caracteres
de más. Espera 6–8 s; si no aparece, no pasa nada (el usuario ve un botón que no señala).

Consecuencias:
- La etiqueta resaltada tiene que estar en `path`, no en una pantalla intermedia.
  Ej.: «Análisis de Camas» es una tarjeta de Inicio, pero `path` es `/dashboard/beds/analytics`.
- Ítems de menú desplegable o de un menú contextual (menú del turno) no se ven al llegar:
  para esos, `boton` debería ser lo que abre el menú, o nada.

## Ejemplo real (`internacion.js`, `traslado`)

```js
{
	id: 'traslado',
	titulo: 'Trasladar a un internado a otra cama',
	path: '/dashboard/beds',
	modulo: 'INTERNACION',
	// primer «»: el ícono de la tarjeta de cama que se resalta al llegar al mapa
	comoLlegar: 'Mapa de camas → ícono «Cambiar Cama» en la cama ocupada.',
	permisos: ['INTERNACION.MOVIMIENTOS.TRASLADAR'],
	// frases que dice el usuario («cómo paso a un paciente a otra cama» es caso del test)
	tags: ['traslado', 'trasladar', 'cambiar cama', 'mover de cama', 'pasar a otra cama', 'paso a otra cama', 'otra cama', 'reubicar', 'pase de sector', 'mover paciente'],
	// qué es y qué NO es
	texto: 'Mueve al internado a una cama libre (puede ser de otro sector). Queda registrado en «Movimientos». No es solo consultar el historial de movimientos.',
	pasos: [
		'En la cama ocupada tocá «Cambiar Cama»: se abre «Mover Paciente de Cama».',
		'Pestaña «Mover a cama libre»: elegí la cama destino.',
		'Completá «Fecha de Ingreso» y «Hora de Ingreso» (obligatorios). Opcional: «Estado Ambulatorio (opcional)» y diagnóstico.',
		'Tocá «Confirmar Movimiento».',
	],
	problemas: [
		{ sintoma: '«Debe seleccionar una cama destino»', causa: 'No elegiste la cama.' },
		{ sintoma: 'Rechaza la fecha', causa: 'La fecha/hora del traslado tiene que ser posterior al movimiento actual.' },
		// el front muestra el ícono igual; el back (requirePermiso) lo rechaza
		{ sintoma: '403 al confirmar', causa: 'Falta INTERNACION.MOVIMIENTOS.TRASLADAR. El ícono se ve igual, el servidor lo rechaza.' },
	],
},
```

Ejemplo de algo que **no existe** escrito como problema (`turnos.js`, `agenda`), sacado de
`{ id: 'cambiar', label: 'Cambiar turno', mock: true }` en `components/Agenda/SlotTurnoMenu.tsx`:

```js
{ sintoma: 'Quiero reprogramar / «Cambiar turno» no hace nada', causa: '«Cambiar turno» está marcado «próx.»: todavía no existe. Cancelá el turno y asigná uno nuevo.' },
```

Ejemplo de sección de la ficha (`historiaClinica.js`, `hc-dieta`): `path: '/dashboard/beds'`,
`seccion: 'dieta'`, `comoLlegar: 'Ficha de la cama → Gestión Enfermería → «Dietas».'`.

## Preguntas fijadas por el test

`tests/asistente.manual.test.js` («ranking: preguntas reales…») exige que estas
preguntas devuelvan primero ese `id`. Antes de quitar un tag o cambiar un título de
estos artículos, buscá la pregunta en el test: camas, agenda, egreso, hc-periodo,
hc-indicaciones, perfil, matriz-permisos, traslado, hc-estudios, hc-controles, sesion,
almacen-solicitudes, config-turnos, personal, revertir-egreso, nueva-admision, hc-ingreso,
facturacion-rendiciones, facturacion-convenios, responder-interconsulta, planilla-turnos,
ticket-turno, consultar-hc, egresos-por-fecha. Además, con la ficha abierta: hc-ingreso,
hc-dieta, hc-evoluciones, hc-epicrisis.
