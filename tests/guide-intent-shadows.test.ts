import assert from "node:assert/strict";
import { it } from "node:test";
import { tokenizeIntent } from "../lib/gentle-graph/arch-guide.ts";

const shadows = (intent: string) => tokenizeIntent(intent, { secondary: true });

it("preserves legacy stopwords, aliases, identifier splitting, accents and ordering", () => {
  const intent = "Con PANTALLA, vista; comando, Órdenes, servicio; loadInvoice_id and vista; versión-42.";
  const primary = ["pantalla", "view", "vista", "comando", "command", "ordenes", "order", "servicio", "service", "load", "invoice", "version"];
  assert.deepEqual(tokenizeIntent(intent), primary);
  assert.deepEqual(shadows(intent).primary, primary);
  assert.deepEqual(tokenizeIntent(""), []);
});

it("adds technical Spanish billing terms without changing the literal channel", () => {
  const intent = "Emitir un comprobante tras autorizar la factura: cobro liquidado.";
  assert.deepEqual(shadows(intent), {
    primary: ["emitir", "comprobante", "tras", "autorizar", "factura", "cobro", "liquidado"],
    secondary: ["issue", "receipt", "authorize", "invoice", "payment", "settled"],
  });
});

it("recognizes technical terms and short phrases across domains", () => {
  const cases: [string, string[]][] = [
    ["Depurar fichas sin actividad con contrato vigente", ["dormant", "purge", "profile", "contract"]],
    ["Apartados, reservas e inventario", ["hold", "reservation", "inventory"]],
    ["Lista de espera para turnos y citas", ["waitlist", "slot", "appointment"]],
    ["Temperatura de un envi\u0301o refrigerado", ["cold", "chain", "temperature"]],
    ["Cadena de frío y temperatura", ["cold", "chain", "temperature"]],
    ["Peso dimensional de los paquetes", ["volumetric", "weight", "parcel"]],
    ["Peso facturable según las dimensiones del paquete", ["billable", "weight", "dimensional", "parcel"]],
  ];
  for (const [intent, secondary] of cases) {
    assert.deepEqual(shadows(intent), { primary: tokenizeIntent(intent), secondary }, intent);
  }
});

it("does not translate noise, substrings, or identifier fragments", () => {
  for (const intent of [
    "¿Dónde está y para qué se usa?", "Where is the protobuf gateway?", "inspeccionar quásares",
    "sobrepeso y superfichas", "cadena, de frío", "inspect prePago and factura_cache", "leer pre-pago",
    "factura", "contráto", "calcularPeso", "emitir_comprobante", "EmitirComprobante", "`pago`", "pago()",
  ]) {
    assert.deepEqual(shadows(intent), { primary: tokenizeIntent(intent), secondary: [] }, intent);
  }
});

it("prioritizes phrases, deduplicates both channels and caps secondary tokens at eight", () => {
  const intent = "receipt emitir recibos comprobante autorizar factura cobro pago liquidado depurar contrato peso dimensional";
  assert.deepEqual(shadows(intent), {
    primary: tokenizeIntent(intent),
    secondary: ["volumetric", "weight", "issue", "authorize", "invoice", "payment", "settled", "purge"],
  });
  assert.deepEqual(shadows(`${"ruido ".repeat(64)}emitir factura`).secondary, []);
});
