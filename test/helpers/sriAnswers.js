// Respuestas SOAP del SRI, sintéticas, con la misma forma que las de soap.test.js.

const envelope = (inner) => `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>${inner}</soap:Body></soap:Envelope>`
const mensajes = (list) => `<mensajes>${list.map((m) => `<mensaje><identificador>${m.id}</identificador><mensaje>${m.message}</mensaje><tipo>ERROR</tipo></mensaje>`).join('')}</mensajes>`

/** Respuesta de recepción. */
export const receptionAnswer = (state, messages = []) => envelope('<ns2:validarComprobanteResponse xmlns:ns2="http://ec.gob.sri.ws.recepcion"><RespuestaRecepcionComprobante>' +
  `<estado>${state}</estado><comprobantes>${messages.length ? `<comprobante><claveAcceso>N/A</claveAcceso>${mensajes(messages)}</comprobante>` : ''}</comprobantes>` +
  '</RespuestaRecepcionComprobante></ns2:validarComprobanteResponse>')

/** Respuesta de autorización; sin `state`, el SRI no tiene la clave. */
export const authorizationAnswer = (key, state, { document = '', messages = [], date = '2026-09-16T08:10:11-05:00' } = {}) => envelope('<ns2:autorizacionComprobanteResponse xmlns:ns2="http://ec.gob.sri.ws.autorizacion"><RespuestaAutorizacionComprobante>' +
  `<claveAccesoConsultada>${key}</claveAccesoConsultada><numeroComprobantes>${state ? 1 : 0}</numeroComprobantes><autorizaciones>` +
  (state ? `<autorizacion><estado>${state}</estado>${state === 'AUTORIZADO' ? `<numeroAutorizacion>${key}</numeroAutorizacion>` : ''}<fechaAutorizacion>${date}</fechaAutorizacion><ambiente>PRUEBAS</ambiente><comprobante><![CDATA[${document}]]></comprobante>${mensajes(messages)}</autorizacion>` : '') +
  '</autorizaciones></RespuestaAutorizacionComprobante></ns2:autorizacionComprobanteResponse>')
