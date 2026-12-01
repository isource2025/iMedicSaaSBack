---
name: actualizar-manual-asistente
description: >-
  Revisa el diff de UI del front de iMedic (iMedicSaaSFront/src/app) y actualiza el
  manual del asistente IA (iMedicSaaSBack/src/asistente/manual/*.js) para que describa
  lo que la interfaz realmente es: etiquetas literales, rutas, permisos y opciones que
  no existen. Verifica con tests/asistente.manual.test.js y abre un PR en el back. Se usa
  cuando se mergean cambios de pantallas, menús, modales o botones en el front, o cuando
  se pide sincronizar, revisar o actualizar el manual del asistente.
---

# Actualizar el manual del asistente según la UI del front

El asistente responde «cómo hago X» / «no me deja Y» con los artículos de
`src/asistente/manual/*.js`. Si el manual nombra un botón que ya no existe, el asistente
lo inventa y el botón «Mostrarme «X»» no encuentra nada. Tu trabajo: que el manual diga
exactamente lo que el front muestra hoy, sacado del código, nunca de suposiciones.

Esquema anotado de un artículo, qué hace cada campo en el ranking y en los botones, y un
ejemplo real: [esquema-articulo.md](esquema-articulo.md). Leelo antes de editar.

## Prohibiciones

- No tocar código del asistente (`src/asistente/*.js` fuera de `manual/` y `rutasFront.js`),
  ni `NOMBRES_HERRAMIENTA` / `FRASES_HERRAMIENTA` ni nada de tools, ni el front.
- No conectarse a bases de datos ni levantar el servidor. No correr nada de `scripts/`.
- No inventar etiquetas: si no la encontrás literal en el front, no la escribas.
- No commitear en `main` ni hacer push directo: rama nueva + PR.

## Checklist

```
- [ ] 0. Preparar repos y línea de base del test
- [ ] 1. Diff de UI y artículos afectados
- [ ] 2. Verificar en el código del front
- [ ] 3. Editar el manual
- [ ] 4. Archivos extra (rutasFront.js, test) solo si corresponde
- [ ] 5. Verificación obligatoria
- [ ] 6. PR (o informe de "no hay cambios")
```

## 0. Preparar

Los dos repos tienen que estar como carpetas hermanas (el test lee `../iMedicSaaSFront`):

```
<raiz>/iMedicSaaSBack   (github.com/isource2025/iMedicSaaSBack)
<raiz>/iMedicSaaSFront  (github.com/isource2025/iMedicSaaSFront)
```

Si falta uno, clonalo al lado. El front tiene que estar en el commit mergeado (`main`
actualizado). En el back: `git checkout main && git pull`, después rama
`manual-asistente/<sha7-del-front>`.

Línea de base, antes de tocar nada (desde `iMedicSaaSBack`):

```bash
node --test tests/asistente.manual.test.js
node --test tests/asistente.rutas.test.js
```

Anotá qué falla de antemano. Hoy en `asistente.rutas.test.js` falla «el índice de
endpoints…» (manifiesto, ajeno al manual): no es tuyo, no lo arregles, mencionalo en el PR.

## 1. Diff de UI y artículos afectados

Rango: el que te pase la automatización (SHA base/head). Si no viene, el último merge:
`HEAD^1..HEAD` para un merge commit, `HEAD~1..HEAD` para squash. En el front:

```bash
git diff --name-only <base>..<head> -- src/app
git diff <base>..<head> -- <archivo>
```

**Entra:** `page.tsx`, `*Client.tsx`, componentes `.tsx`, modales, menús
(`components/Sidebar/Sidebar.tsx`), gates (`utils/permisos.ts`, `hooks/usePermiso.ts`),
`components/beds/seccionesUrl.ts`, mensajes de toast/error en `.ts`.

**No entra:** `*.css`, `*.module.css`, `*.test.tsx`, cambios de solo `className`/estilos
inline, tipos, servicios HTTP sin texto visible, `dashboard/super-admin/**` (el asistente
no lo ofrece), `components/Asistente/**` (salvo el artículo `asistente`).

Si después de filtrar no queda nada con texto visible, ruta, permiso u opción
habilitada/deshabilitada → **terminá acá** (ver paso 6, "sin cambios").

Mapeo archivo → artículos (buscá con `rg` en `src/asistente/manual/`):

| Archivo del front | Cómo encontrar los artículos |
|---|---|
| `src/app/dashboard/<ruta>/page.tsx` o `*Client.tsx` hermano | `rg "path: '/dashboard/<ruta>'"` (en `almacenFacturacion.js` el path usa la constante `ALMACEN`) |
| `components/beds/<carpeta>/*Section.tsx` | por `seccion:` (tabla de abajo) |
| `components/beds/BedCard.tsx`, `BedsList.tsx`, `BedFilters.tsx`, `BedFloatingActions.tsx`, `components/modals/**` | `path: '/dashboard/beds'` sin `seccion` (camas, egreso, traslado, intercambio, asignar-cama) |
| `components/beds/sidebar/SidebarFilters.tsx` | `ficha-cama` (grupos del menú de la ficha) y los `comoLlegar` de `historiaClinica.js` |
| `components/Sidebar/Sidebar.tsx` | todo `comoLlegar` que empiece con «Menú:», más `menu` e `inicio` |
| `components/Agenda/**` | `turnos.js` (agenda, planilla-turnos, ticket-turno, atencion-turno) |
| `components/admission/**` | `admision.js` y egreso/revertir/modificar en `internacion.js` |
| Cualquier otro | `rg -F "<texto viejo>" src/asistente/manual` con cada etiqueta que el diff borró o cambió |

Carpeta de `components/beds/` → `seccion`: `hc-ingreso`→`hcIngreso`, `indicaciones`,
`evoluciones`, `evolucion`→`evolucion-enfermeria`, `controles`→`controles-frecuentes`,
`medicacion`→`medicacion-suministrada`, `dieta`, `balance-hidrico`, `insumos`,
`estudios`→`solicitudEstudios`, `laboratorios`, `interconsulta`, `protocolos`,
`procedimientos`, `epicrisis`, `adjuntos`, `movimientos`.

El último renglón de la tabla es el que más rinde: toda etiqueta que el diff quitó
(`-` en el diff) y aparece entre «» en el manual es un artículo desactualizado seguro.

## 2. Verificar en el código del front

Para cada artículo afectado, abrí el componente **completo** (no solo el hunk) y sacá:

- **Etiquetas exactas**: texto JSX del botón, `title`, `aria-label`, `placeholder`,
  `label:` de arrays de opciones (ej. `SlotTurnoMenu.tsx`), títulos de modal, pestañas,
  mensajes de toast/validación. Con mayúsculas, tildes y puntuación tal cual.
  Ícono sin texto → usá su `title`/`aria-label` (es lo que el asistente puede señalar).
- **Ruta**: carpeta de `src/app/dashboard/**/page.tsx`. Si la página solo hace
  `redirect(...)`, el artículo va a la ruta destino.
- **Cómo se llega**: ítem del menú en `Sidebar.tsx` (`label` + `path` + `submoduloId`),
  tarjeta de Inicio, botón de otra pantalla, o «No está en el menú».
- **Permisos del front**: `puede('MOD.SUB.ACCION')`, `puedeSubmodulo('MOD','SUB')`,
  `tienePermiso(...)`, `puedeVerSeccion(...)` y roles (`rol?.nombre === 'ADMIN'`, etc.).
- **Permisos del back**: el endpoint que llama el botón (servicio en
  `src/app/services/*`) → `rg "requirePermiso|requireAnyPermiso" src/routes` en el back.
  Si el front muestra el botón pero el back exige otro permiso, eso va a `problemas`
  («El ícono se ve igual aunque falte el permiso: el servidor lo rechaza al confirmar»).
- **Lo que no anda**: `mock: true` (se ve «próx.»), «Próximamente disponible»,
  `disabled={...}` y su condición, ítems de menú con `path` sin `page.tsx`.
- **Condiciones de visibilidad**: estado del registro (libre/ocupada, pendiente,
  egresada), autoría, días pasados, rol. Cada una suele ser un `problema` real.

El código de permiso tiene que existir en la matriz del back (`src/utils/permisos.js`,
`todosLosCodigos()`); si el front pide uno que no está, no lo pongas en `permisos`:
describilo en `problemas` y anotalo como duda para el humano.

## 3. Reglas de redacción

- **Literal**: toda etiqueta de la UI va entre «» y copiada del código. Lo que no es
  etiqueta (explicación) va sin comillas. Español rioplatense, voseo («tocá», «elegí»).
- **`comoLlegar` y `boton`**: el primer «…» de `comoLlegar` (o `boton`, si existe) es lo
  que el front va a buscar y resaltar en la pantalla de destino (ver esquema). Tiene que
  ser un elemento clickeable visible en `path`. Si el primer «» no lo es, poné `boton`.
- **Lo que NO existe o no anda también se escribe**: opción «próx.», sección en
  desarrollo, pantalla sin página, botón que se ve pero el servidor rechaza, «no se
  puede desde acá: hacelo en …». Es lo que evita que el asistente invente atajos.
  Nunca borres una de estas aclaraciones salvo que el diff muestre que ya existe.
- **`problemas`**: síntoma = lo que el usuario ve o dice (mensaje literal si hay);
  causa = por qué pasa + qué hacer. Solo problemas que salen del código (validaciones,
  gates, condiciones). Mantené los que siguen vigentes; actualizá el mensaje si cambió.
- **`tags`**: no saques tags que el ranking usa (ver paso 5). Sumá la etiqueta nueva y
  frases que diría un usuario. Frases de 2+ palabras pesan más que palabras sueltas.
- **Cambios mínimos**: tocá solo lo que el diff afectó; no reescribas artículos enteros
  ni cambies el estilo del archivo.
- **Pantalla que desapareció**: no borres el artículo. Si hay pantalla equivalente,
  mové `path`/`comoLlegar`/pasos ahí. Si no hay, dejá el artículo con `texto` que arranque
  «Ya no existe en el sistema: …» y qué hacer en su lugar, `path` a la pantalla más
  cercana que exista (el test exige ruta real) y avisalo en el PR.
- **Pantalla nueva** (`page.tsx` nuevo bajo `dashboard/`, fuera de `super-admin`):
  artículo nuevo con `id` único en kebab-case, en el archivo del área:

  | Ruta | Archivo |
  |---|---|
  | `/dashboard/beds/**`, `/dashboard/bandeja-pedidos`, movimientos | `internacion.js` |
  | secciones de la ficha (`?seccion=`) | `historiaClinica.js` |
  | `/dashboard/patients/**`, `/dashboard/admission/**` | `admision.js` |
  | `/dashboard/turnos/**` | `turnos.js` |
  | `/dashboard/almacen/**`, `/dashboard/billing/**`, `/dashboard/reports/**` | `almacenFacturacion.js` |
  | configuración, personal, perfil, settings, inicio, temas generales | `configuracion.js` |

  Si es un hub, redirección o tabla sin acciones, en lugar de artículo podés proponer
  sumarla a `SIN_ARTICULO` del test (paso 4) y explicarlo.
- **Sección nueva de la ficha**: artículo en `historiaClinica.js` con `seccion` igual al
  id de `SECCIONES_DESDE_URL` (`seccionesUrl.ts`). Si la sección no está en ese set, no
  pongas `seccion` (no se puede abrir por URL) y anotalo como duda.

## 4. Qué más actualizar (y qué no)

- **`src/asistente/rutasFront.js`**: si el diff agrega o borra un `page.tsx` bajo
  `src/app/dashboard/` (fuera de `super-admin` y de rutas `[param]`), actualizá `RUTAS`
  en orden alfabético. Lo controla `tests/asistente.rutas.test.js`.
- **`docs/ASISTENTE.md` sección 7 «Manual»**: solo si cambia la cantidad de artículos
  o la lista de cosas que «no existen o no andan» de ese párrafo. Contá con
  `node -e "console.log(require('./src/asistente/manual').ARTICULOS.length)"`.
- **`tests/asistente.manual.test.js`**: solo si el cambio de UI es legítimo y rompe una
  expectativa: pantalla nueva sin artículo a propósito (`SIN_ARTICULO`), o una pregunta
  del ranking cuyo destino cambió porque la funcionalidad se movió o desapareció. Nunca
  cambies un caso del ranking para que pase un texto peor: primero ajustá `tags`.
  Cada cambio al test va explicado en el PR (caso viejo → nuevo y por qué).
- **No tocar**: `manual.js` (motor, `SINONIMOS`, `LEMAS`), `ejecutar.js`, tools,
  `NOMBRES_HERRAMIENTA` / `FRASES_HERRAMIENTA`, el front.

## 5. Verificación obligatoria

Desde `iMedicSaaSBack`:

```bash
node -e "require('./src/asistente/manual')"     # sintaxis de los .js del manual
node --test tests/asistente.manual.test.js
node --test tests/asistente.rutas.test.js       # si tocaste rutasFront.js o paths
```

El test del manual valida: toda ruta de `rutasFront.RUTAS` (salvo `SIN_ARTICULO`) tiene
artículo; ids únicos; `titulo`, `path`, `modulo`, `comoLlegar`, `texto` y `tags`
presentes; `permisos` es lista de códigos reales; `problemas` con `sintoma` y `causa`;
`seccion` de `/dashboard/beds` existe en `seccionesUrl.ts`; y 38 preguntas reales del
ranking caen primero en su artículo (`docs/ASISTENTE.md` dice 18: está desactualizado).

Si falla el ranking: leé el mensaje (`«pregunta» → ids`), ajustá `tags`/`titulo` del
artículo correcto (o sacá del que se coló la frase que no le corresponde) y volvé a
correr. Si una falla no se resuelve sin tocar el motor: **no abras PR**; dejá la rama sin
push e informá la falla, el diff que la causa y qué probaste.

Un test que ya fallaba en la línea de base no bloquea, pero tiene que seguir siendo la
única falla y se menciona en el PR. Cualquier falla nueva bloquea el PR.

## 6. Salida

**Sin cambios**: si el diff no afecta al manual, no crees rama ni PR. Respondé una línea:
`Sin cambios en el manual: <rango> solo toca <estilos / tests / super-admin / …>.`

**Con cambios**: commit en la rama, push y `gh pr create` en `isource2025/iMedicSaaSBack`.
Agregá al commit solo los archivos que tocaste (`git add src/asistente/manual/ ...`,
nunca `git add -A`): el árbol puede tener cambios ajenos sin commitear.

Título: `manual asistente: <área/s> según front <sha7>` (ej.
`manual asistente: agenda y egreso según front a1b2c3d`).

Cuerpo:

```markdown
## Cambios de UI (front <base7>..<head7>)
- `src/app/components/Agenda/SlotTurnoMenu.tsx`: «Cambiar turno» dejó de ser «próx.».

## Artículos tocados
| id | archivo | qué cambió |
|---|---|---|
| agenda | turnos.js | pasos: reprogramar con «Cambiar turno»; se quitó el problema «próx.» |

## Otros archivos
- `rutasFront.js`: + `/dashboard/...` (página nueva).
- `tests/asistente.manual.test.js`: «quiero reprogramar un turno» sigue en `agenda` (sin cambios) / <caso> → <id> porque …

## Verificación
- `node --test tests/asistente.manual.test.js`: OK (N/N).
- Fallas previas ajenas: <ninguna | test y motivo>.

## Dudas para revisar
- <permiso que el front pide y no está en la matriz, etiqueta ambigua, pantalla sin menú…>
```

Si no hay dudas, escribí «Ninguna». Las dudas son importantes: preferí preguntar antes
que escribir algo que el código no confirma.
