# Facturero · Dotrino

**Facturación electrónica contra el SRI de Ecuador, desde el navegador.** Cargas tu firma
electrónica (`.p12`/`.pfx`), emites la factura, la app la firma en tu aparato, la envía al
SRI y guarda la autorizada en tu almacén. [`facturero.dotrino.com`](https://facturero.dotrino.com/)

> **Parte del ecosistema [Dotrino](https://dotrino.com).** Dotrino es un ecosistema de
> aplicaciones centradas en la privacidad de los datos: tu información es tuya, y las
> decisiones sobre ella también — qué compartes, con quién, cuándo y por qué. Sin
> anuncios, sin cookies, sin rastreo de datos, sin vender tu identidad a nadie.

**Cómo se usa:** [wiki.dotrino.com/apps/facturacion](https://wiki.dotrino.com/apps/facturacion/).
Este README es para quien desarrolla.

## Cómo funciona

| Paso | Dónde | Detalle |
|---|---|---|
| XML de la factura | `src/sri/xml.js` | esquema **1.1.0**, escrito ya en forma canónica C14N |
| Clave de acceso | `src/sri/accessKey.js` | 49 dígitos, módulo 11, código numérico calculado |
| Abrir la firma | `src/sri/p12.js` | node-forge; la llave se importa a WebCrypto **no extraíble** |
| Firmar | `src/sri/xades.js` | XAdES-BES, RSA-SHA1, plantilla de [ec-sri-invoice-signer](https://github.com/bryancalisto/ec-sri-invoice-signer) |
| Enviar y consultar | `src/sri/soap.js` | directo al SRI, **sin servidor intermedio** |
| Leer un comprobante | `src/sri/invoiceReader.js` | del XML a los datos de la app (lo contrario de `xml.js`) |
| Recuperar | `src/lib/recover.js` | por clave de acceso, consultando al SRI |
| Buscar las que faltan | `src/lib/gaps.js` | rehace la clave de los números que faltan y las recupera sola |
| Guardar | `src/lib/repo.js` | `@dotrino/store`, un hilo por día |
| RIDE | `src/components/RidePrint.vue` | HTML + diálogo de impresión, con los datos del XML **autorizado**; código de barras en `src/lib/code128.js` |

### Llamar al SRI desde el navegador

El SRI contesta el POST con `Access-Control-Allow-Origin: *`, pero su cortafuegos rechaza
la petición `OPTIONS` previa. Por eso el sobre SOAP va con `Content-Type: text/plain` y
**sin** `SOAPAction` ni ninguna otra cabecera: así el navegador no hace esa petición previa.
**No está documentado por el SRI** (comprobado el 2026-09-16). Si lo cambian, el envío
falla con `sri-unreachable` y se ve en pantalla. No hay relevo de respaldo.

### La firma electrónica

- El `.p12` de cada emisor se guarda **sellado** con la llave de cifrado del perfil
  (`id.encrypt` para uno mismo, con verificación de apertura antes de guardar).
- **La contraseña no se guarda nunca.** Desbloquear deja en memoria una `CryptoKey` no
  extraíble. Recargar vuelve a cerrarla.
- El par llave/certificado se elige por `keyUsage`, nunca por posición: el `.p12` del
  Banco Central trae primero el de cifrado.
- forge no abría un `.p12` AES (el formato por defecto de OpenSSL 3) con contraseñas con
  ñ o tildes. PBES2 usa UTF-8 y el MAC usa BMPString (RFC 7292 B.1). `readP12` lo corrige.

### Emisores, cada uno con su firma

- **Varios emisores:** un RUC, una serie (establecimiento + punto de emisión) y un ambiente
  (pruebas o producción), con su propio secuencial.
- **Una firma por emisor.** Se carga en el mismo formulario del emisor y se guarda como
  `signature:<issuerId>`. Se desbloquea por emisor y se borra con él.
  - El archivo se abre con su contraseña **antes** de guardar el emisor: una contraseña
    equivocada no deja un emisor a medias.
  - **Duplicar** copia también la firma ya sellada (útil para sacar producción de pruebas),
    y en la copia se puede reemplazar.
- **Qué emisor se usa:** se elige al facturar (`draft.issuerId`), y el borrador lo recuerda.
- **Series repetidas:** no se pueden guardar dos emisores con el mismo RUC, serie y ambiente
  (`duplicate-series`). Tendrían dos contadores para la misma numeración y el SRI rechazaría
  la segunda factura (45).
- **Copia del emisor en la factura:** cada factura guarda su `issuerId` y una copia del emisor
  al emitirla. Si luego se edita o se borra el emisor, el RIDE sigue saliendo con los datos
  originales.
- **Logo del emisor** (opcional): sale arriba del recuadro del emisor en el RIDE. Se reduce en
  el aparato al elegirlo (`src/lib/logo.js`: máx. 600×300 px sobre blanco, PNG → WebP → JPEG
  hasta caber en 150 KB) y se guarda aparte como `logo:<issuerId>`, para que subir el
  secuencial en cada factura no vuelva a copiar la imagen a la bóveda. **Duplicar** lo copia;
  quitarlo en la copia no toca el original; se borra con el emisor. El RIDE usa el logo que el
  emisor tiene **hoy** (la factura no guarda copia): si el emisor ya no existe, sale sin logo.
- Las reglas sobre la lista de emisores viven en `src/lib/issuers.js`, sin almacén ni interfaz.

### Compradores

- **Dónde viven:** se registran en su pestaña (o desde la factura) y se guardan en
  `facturero.buyers`. Son de **todos** los emisores.
- **Qué se pide:** identificación y nombres o razón social. Correo, teléfono y dirección son
  opcionales; un correo que se ponga tiene que tener forma de correo, y puede haber varios
  separados por comas (van juntos en el campo adicional «Email»). Al **importar**, lo que no
  es un correo se quita y el cliente entra igual, con una nota en su fila. No se registra dos veces
  la misma identificación. El correo **no** es obligatorio (dueño, 2026-09-16): la tabla 13 de
  la ficha que lo marca así es la del registro de clientes del sistema gratuito del SRI, no una
  regla de la factura (en el XML va como campo adicional opcional).
- **«Consumidor final»:** es fijo (07 · 9999999999999 · CONSUMIDOR FINAL, tabla 6), no se
  guarda ni se edita, y es el comprador **por defecto** de cada factura (§9.10). Por encima
  de USD 50 hay que elegir o registrar al comprador.
- **En el borrador:** guarda `buyerKey`, y la factura guarda una copia del comprador al
  emitirla.
- **Al corregir** una factura sin `buyerKey`, el comprador queda sin elegir. No se cae en
  consumidor final.
- La lógica vive en `src/lib/buyers.js`.

### Productos

- **Dónde viven:** `facturero.products`. Son de todos los emisores y sus campos siguen la
  tabla 12 de la ficha: código principal, código auxiliar, descripción, valor unitario y
  tarifa de IVA. La unidad de medida va en `unidadMedida`. No se repite el código.
- **En la factura:** elegir un producto en una línea **copia** sus datos a la línea
  (`lineFromProduct`). Cambiar el producto después no toca borradores ni facturas.

### Importar

- **Qué lee:** los reportes de Facturero Móvil, «Reporte de clientes» y «Reporte-Bienes».
  Todo en el aparato, con vista previa por fila (nuevo, ya registrado, no entra con su
  motivo, se omite), y guardado de una sola vez con `importThreads`.
- **`src/import/xls.js`:** un «.xls» puede ser Excel 97-2003 de verdad (BIFF8 en un
  contenedor OLE2) o una tabla HTML. Se distingue por los bytes. Facturero Móvil exporta
  los clientes en BIFF8 y los bienes en HTML.
  - Lector propio de OLE2 y BIFF8: no hay librería al día en npm (SheetJS publica sus
    versiones corregidas fuera).
  - Tolera las cadenas de sectores solapadas del reporte de clientes, que xlrd llama
    corrupción.
- **`src/import/factureroMovil.js`:** busca las columnas por su encabezado, incluida la
  errata «Descipcion».
  - Quita el apóstrofo con el que Excel guarda las identificaciones.
  - No importa: consumidor final, productos inactivos, tarifas históricas ni ICE.
- **Pruebas:** con archivos sintéticos (`test/fixtures/import/`). Los .xls de clientes los
  genera LibreOffice y el de bienes imita el HTML real. Ningún dato real entra al repo.
- **«¿Necesitas otro importador?»:** manda el pedido por `feedback.dotrino.com`, el mismo
  relevo que «Solicita una app» y «Contacto», firmado por el perfil y con un archivo
  opcional de hasta 1 MB, que alcanza para una muestra (el relevo admite 5 MB; ver
  `dotrino-feedback`, envío con adjunto). Es un envío
  explícito y la pantalla avisa de que el archivo llega por correo a Dotrino.

### Almacén

- Un hilo **por día** (`facturero.invoices.aaaa-mm-dd`). El store recorta cada hilo a un
  tope y descarta lo más viejo sin avisar; se abre con `maxPerThread: 50000` (compradores y
  productos pueden pasar de 1000 en un hilo). Las facturas se conservan 7 años.
- El XML firmado y el autorizado van comprimidos con gzip.
- **Borradores.** El formulario se autoguarda como `draft` en `facturero.settings` (uno solo).
  «Guardar borrador» lo aparta en `facturero.drafts` (uno por entrada, id = uuid) y deja el
  formulario vacío; se listan arriba en Facturas. Un borrador abierto desde ahí lleva
  `savedKey`: guardarlo otra vez lo actualiza y emitirlo lo quita. «Continuar» guarda antes lo
  que hubiera a medias en el formulario (`resumeSavedDraft`). `loadDraft` espera a la última
  escritura del borrador, porque el formulario guarda al desmontarse sin esperar.
- **Copiar como nueva** (detalle de una factura): `draftFromInvoice` arma un borrador con su
  emisor, comprador, líneas y pago, y `openInForm` lo pone en el formulario. Una factura
  enviada no se edita.
- **Nombre del PDF:** el RIDE pone `document.title = FA-<número>` mientras imprime; el diálogo
  del navegador lo propone como nombre (`FA-001-001-000000101.pdf`).
- Separado **por perfil**, con `@dotrino/store` ≥ 0.10.0. Hasta 0.9.0 la moneda de support
  abría el store sin identidad y, si ganaba la carrera, todo caía fuera del perfil.
  `services/store.js` igual comprueba `store.profileId` antes de devolver el store.
- **Respaldo en la bóveda** con `@dotrino/store` ≥ 0.11.0 (y `dotrino-vault` ≥ 0.115.0): se
  lee y se escribe en el navegador, y se copia a la bóveda por detrás, por partes y cifrado.
  Hasta 0.10.0 la copia iba en un solo mensaje y pasado 1 MB dejaba de llegar sin avisar.
  **Ajustes → Dónde están tus datos** (`BackupCard.vue`) dice «Respaldado en tu bóveda» o
  «Solo en este navegador» con el motivo, y tiene «Sincronizar ahora». Lo que llega de otro
  aparato recarga emisores/compradores/productos o la lista de facturas (`state.js`).

### Sin «RUC Proveedor» (decidido por el dueño el 2026-09-16)

- **Qué pide la norma:** la resolución NAC-DGERCGC26-00000027 (Registro Oficial 335,
  28/07/2026) y el Anexo 26 de la ficha 2.34. Quien usa el sistema de un proveedor pone
  `<campoAdicional nombre="RUC Proveedor">` con el RUC de ese proveedor. El plazo para los
  emisores vence el 26/09/2026.
- **Por qué Facturero no lo pone:** el art. 2 define como proveedor a quien desarrolla o es
  dueño del código de un sistema **«con la finalidad de ser comercializados»**. Facturero es
  gratuito y no se vende, así que no hay proveedor ni RUC que poner.
- **Lo que no está resuelto:**
  - El SRI no ha publicado un criterio sobre software gratuito o de código abierto.
  - El XSD no puede exigir el campo y la ficha no trae ningún código de error nuevo.
  - No se probó si el servicio de autorización lo revisa.
- **Si Facturero se vende o se implanta para un cliente**, esto cambia: quien lo
  comercialice tiene que registrarse (actividad J62021002) y su RUC va en las facturas.
- Si el SRI publica un criterio, se revisa esta decisión.

## Estados de una factura

`signed` (firmada, sin respuesta) → `received` (RECIBIDA, esperando) → `authorized` o
`rejected` (NO AUTORIZADO). Una `returned` (DEVUELTA) o `rejected` se corrige y se
reenvía **con la misma clave, número y fecha** (ficha técnica §5.10). El secuencial se
reserva antes de firmar: un fallo deja un hueco, nunca un número repetido.

**Valen los datos que autorizó el SRI** (`applyAuthorization`, en `src/lib/emit.js`). Si el
comprobante autorizado es el que se envió, la factura no cambia. Si es otro, el emisor, el
comprador, las líneas y los totales se sacan de su XML.

### Consultar antes de corregir

- **Cuándo:** si la factura está en `signed` o su último envío quedó con error
  (`lastError`), `ensureCorrectable` pregunta primero por su clave. Se hace al pulsar
  «Corregir» y otra vez al enviar la corrección.
- **Autorizada:** se guarda como autorizada y no se corrige. **En proceso:** pasa a `received`
  y no se corrige. Las dos se explican en el detalle.
- **Sin respuesta del SRI:** no se deja corregir (`correction-check-failed`).
- **43/70 al reenviar** («ya la tengo»): se consulta, y si lo autorizado es lo de antes, quedan
  esos datos y se avisa de que la corrección no se aplicó.

### Recuperar una factura

**Facturas → Recuperar factura.** Se pegan claves de acceso (una por línea, con o sin espacios
y guiones) o se sube el XML.

- **La fuente es siempre el SRI:** del archivo subido solo se saca la clave. Se consulta
  `AutorizacionComprobantesOffline` en el ambiente que dice la clave.
- **Emisor:** el que tenga ese RUC, serie y ambiente. Si no existe, se dice cuál crear.
- **Ya guardada:** si está autorizada no se toca; en otro estado queda como diga el SRI.
- **Secuencial:** si el recuperado es mayor o igual que el siguiente del emisor, el siguiente
  pasa a ser recuperado + 1. Nunca baja.
- **Los importes se copian del XML**, no se recalculan: otro sistema pudo redondear distinto.
- **Lo que no entra:** otros tipos de comprobante, y facturas con ICE, otros cargos (fletes,
  seguros…) o formas de pago fuera de la tabla 24. Se rechazan diciéndolo
  (`sri-unsupported-invoice`), porque la app no sabría enseñar un total que cuadre.

### El código numérico se calcula

Los 8 dígitos de la clave que elige el emisor salían al azar. Ahora salen de `numericCode`:
HMAC-SHA256 del tipo de comprobante, RUC, ambiente, serie y secuencial, con el **id del emisor**
como secreto, reducido a 8 dígitos.

- **Por qué con secreto:** los demás datos están impresos en cualquier factura. Sin él, quien
  tenga una calcularía las claves de las otras y las consultaría en el SRI.
- **Por qué el id del emisor:** es un uuid al azar que ya estaba en `facturero.settings` (y en su
  respaldo), aparte de las facturas, y no sale en el XML ni en el RIDE.
- **La fecha no entra:** es lo único que hay que probar al rehacer una clave.
- **La fórmula no se cambia:** las facturas ya emitidas dejarían de poder rehacerse. Una prueba
  fija su valor.
- **La clave se calcula una vez, al emitir.** Reenviar y corregir usan la guardada. Las facturas
  de antes conservan la suya.
- **Un número repetido el mismo día da la misma clave.** Si ya está guardada, no se emite
  (`sequential-used`). Si la emitió otro aparato sin sincronizar, el SRI contesta 43/70; se
  comparan las firmas y se avisa de que la nueva no se emitió (`number-taken`).

### Las facturas que faltan se recuperan solas

Al abrir la app, y cada hora mientras siga abierta, `recoverMissing` busca los números que
faltan de cada serie, rehace su clave con cada fecha posible y la pide con `recoverInvoice`. Si
aparece, se dice en una línea en Facturas. Si no, no se dice nada.

- **Desde cuándo:** desde la primera factura con el código calculado. Emitirla abre el registro
  `gaps:<ruc>-<ambiente>-<estab>-<punto>` en `facturero.settings`.
- **Hasta dónde:** hasta el último número repartido, aunque no quede ninguna factura guardada.
- **Fechas:** de la factura anterior a la siguiente, y nunca después del día en que se notó.
- **Límites:** 24 h desde que se nota el hueco, 20 días probados por pasada, 6 h entre pasadas.
- **No se repite:** un número que el SRI no conoce, o que no autorizó, queda en `unknown`. De un
  tramo largo se prueban tres números por cada extremo; si ninguno existe, se marca entero.
- **Errores:** sin conexión se sigue en la próxima pasada por el mismo día. Tras 5 respuestas
  inservibles sobre un mismo número, se marca.
- **No cubre** las facturas de antes de este cálculo, ni perder también el emisor (sin su id no
  hay con qué rehacer la clave).

## Desarrollo

```bash
npm install
npm run dev        # https://localhost:3140 (certificado autofirmado)
npm test           # unidad: necesita openssl y xmllint
npm run test:e2e   # navegador + SRI de PRUEBAS (necesita red)
```

- **`npm test`**
  - Valida el XML contra el XSD oficial (`test/fixtures/xsd/`).
  - Verifica la firma con **xml-crypto + node:crypto**, que no comparten código con el
    firmador.
  - Genera los certificados de prueba con openssl en cada corrida. **Ningún `.p12` entra
    al repo.**
  - Recuperar, corregir y buscar las que faltan (`test/recover.test.js`, `test/gaps.test.js`) corren con el almacén en memoria y
    respuestas del SRI sintéticas (`test/helpers/`).
- **`test/e2e/recover.e2e.mjs`** hace lo mismo en el navegador, con el SRI interceptado.
- **`npm run test:e2e`** recorre además emisor → firma → emisión → respuesta real del SRI →
  recarga. La firma de prueba no está acreditada, así que lo esperado es **NO AUTORIZADO
  (39)**.
- **Con una firma acreditada funciona:** el dueño la usa en producción (dicho por él el
  2026-12-22).

## Pendiente

- Notas de crédito, retenciones y guías de remisión.
- Enviar el XML y el RIDE al correo del comprador. Hoy se descargan, se imprimen o se
  comparten desde el aparato.
- El store guarda todo en un único valor de IndexedDB. Con años de facturas eso pesa. Los
  bytes deberían ir a `dotrino-content` cuando esté listo para esto. Mientras tanto está
  la descarga del mes en `.zip`.

MIT
