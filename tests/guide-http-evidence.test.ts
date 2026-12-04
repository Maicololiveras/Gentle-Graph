import assert from "node:assert/strict";
import {test} from "node:test";
import {httpRouteSearchTerms, httpRouteSites, parseHttpIntent, scoreHttpRoutes} from "../lib/gentle-graph/http-route-evidence.ts";

test("parses one bounded route intent and provides only static search terms", () => {
  assert.deepEqual(parseHttpIntent("GET /deliveries//:deliveryId/notes/ — ¿Dónde se consultan las notas?"),
    {method: "GET", pathname: "/deliveries/:param/notes"});
  const query = parseHttpIntent("Where is `post /work-orders/{orderId}/notes` handled?");
  assert.deepEqual(query, {method: "POST", pathname: "/work-orders/:param/notes"});
  assert.deepEqual(httpRouteSearchTerms(query!), ["work-orders", "notes"]);
  assert.deepEqual(parseHttpIntent("handler for '/health/'"), {pathname: "/health"});
  assert.deepEqual(parseHttpIntent("GET /"), {method: "GET", pathname: "/"});
  assert.deepEqual(parseHttpIntent('HEAD "/health"'), {method: "HEAD", pathname: "/health"});
  assert.deepEqual(httpRouteSearchTerms(parseHttpIntent("GET /--option/:id")!), []);
  for (const text of ["loadOrder", "GET https://host/deliveries", "GET //host/deliveries", "GET /one or /two",
    "GET /../notes", "GET /notes?where=other", "GET /notes.*", "GET /notes;echo", "GET /notes|cat", "GET /a$(b)",
    'GET /notes"more', "GET /notes),other", "GET /notes,other"])
    assert.equal(parseHttpIntent(text), undefined, text);
});

test("extracts literal Express routes with exact source lines, including inside nested callbacks", () => {
  const source = [
    'import express, { Router as makeRouter } from "express";',
    'const app = express();',
    'const router = makeRouter();',
    'app.get("/health", handler);',
    'describe("setup", () => {',
    '  const router = express.Router();',
    '  it("adds routes", () => {',
    "    router.post(/* path */ '/deliveries/:id/', handler);",
    '    router.put(',
    '      "/deliveries/:deliveryId", handler);',
    '  });',
    '});',
    'router.patch("/deliveries/:id", handler);',
    'const expressCjs = require("express");',
    'const cjs = expressCjs.Router();',
    'cjs.delete("/deliveries/:id", handler);',
  ].join("\r\n");
  assert.deepEqual(httpRouteSites("routes.ts", source), [
    {method: "GET", pathname: "/health", line: 4},
    {method: "POST", pathname: "/deliveries/:param", line: 8},
    {method: "PUT", pathname: "/deliveries/:param", line: 9},
    {method: "PATCH", pathname: "/deliveries/:param", line: 13},
    {method: "DELETE", pathname: "/deliveries/:param", line: 16},
  ]);
});

test("requires real Express bindings and rejects synthetic route syntax and nonliteral or mounted paths", () => {
  const source = [
    'import express from "express";',
    'const app = express();',
    'const router = new Map();',
    'const api = { get() {} };',
    'router.get("/fake", fn); api.get("/fake", fn);',
    'fake.app.get("/fake", fn);',
    'function shadow(app) { app.get("/fake", fn); }',
    'const fake = app => app.get("/fake", fn);',
    '{ app.get("/fake", fn); const app = new Map(); }',
    '// app.get("/fake", fn);',
    '/* app.post("/fake", fn); */',
    'const example = \'app.get("/fake", fn);\';',
    'const template = `example ${`app.get("/fake", fn);`} end`;',
    'const re = /app.get("fake", fn);/;',
    'app.get(`/dynamic/${id}`, fn);',
    'app.get(`/static-template`, fn);',
    'app.get("/fake" + suffix, fn);',
    'app.get(["/fake"], fn);',
    'app.get(/\\/fake/, fn);',
    'app.get("https://host/fake", fn);',
    'app.get("/files/*", fn);',
    'app.use("/api", express.Router());',
    'app.get("/real", fn);',
  ].join("\n");
  assert.deepEqual(httpRouteSites("routes.js", source), [{method: "GET", pathname: "/real", line: 23}]);
  assert.deepEqual(httpRouteSites("routes.txt", source), []);
  assert.deepEqual(httpRouteSites("false.ts", 'const router = Router(); router.get("/fake", fn);'), []);
});

test("ignores TypeScript parameter shadowing and Express settings get", () => {
  const source = [
    'import express from "express";',
    'const app = express();',
    'function shadow(app: Map<string, string>): void { app.get("/fake", fn); }',
    'const shadowArrow = (app: Map<string, string>): void => app.get("/fake", fn);',
    'app.get("/fake",);',
    'app.get("/real", fn);',
  ].join("\n");
  assert.deepEqual(httpRouteSites("typed.ts", source), [{method: "GET", pathname: "/real", line: 6}]);
});

test("joins only unambiguous C# route prefixes and pairs same-declaration verb attributes", () => {
  const source = [
    '// [Route("fake")] public class Fake {}',
    '[ApiController, Route("api/work-orders/")]',
    'public sealed class OrdersController : ControllerBase {',
    '  [HttpGet("{orderId}")]',
    '  public IActionResult Read() => Ok();',
    '  [HttpPost]',
    '  [Route("{orderId}/notes")]',
    '  public IActionResult Add() => Ok();',
    '  [Route("{orderId}/notes"), HttpPut]',
    '  public IActionResult Update() => Ok();',
    '  [Route(@"summary")]',
    '  public IActionResult Summary() => Ok();',
    '  [HttpDelete("~/archive/{id}")]',
    '  public IActionResult Delete() => Ok();',
    '  private const string Sample = @"[HttpGet(""fake"")] public object Fake() => null;";',
    '  /* [Route("fake")] public object Fake() => null; */',
    '  [HttpGet("fake" + Tail)] public object Dynamic() => null;',
    '}',
    '[Route("one"), Route("two")]',
    'public class Ambiguous {',
    '  [HttpGet("x")] public object Skip() => null;',
    '  [HttpGet("/absolute")] public object Keep() => null;',
    '}',
  ].join("\n");
  assert.deepEqual(httpRouteSites("Orders.cs", source), [
    {pathname: "/api/work-orders", line: 2},
    {method: "GET", pathname: "/api/work-orders/:param", line: 4},
    {method: "POST", pathname: "/api/work-orders/:param/notes", line: 7},
    {method: "PUT", pathname: "/api/work-orders/:param/notes", line: 9},
    {pathname: "/api/work-orders/summary", line: 11},
    {method: "DELETE", pathname: "/archive/:param", line: 13},
    {pathname: "/one", line: 19},
    {pathname: "/two", line: 19},
    {method: "GET", pathname: "/absolute", line: 22},
  ]);
});

test("keeps C# root prefixes, ignores raw strings, and rejects unresolved controller tokens", () => {
  const source = [
    '[Route("/")] public class Root {',
    '  string Sample = """',
    '  [HttpGet("/fake")] public object Fake() => null;',
    '  """;',
    '  [HttpGet("live")] public object Live() => null;',
    '}',
    '[Route("api/[controller]")] public class Unknown {',
    '  [HttpGet("relative")] public object Skip() => null;',
    '  [HttpGet("/absolute")] public object Keep() => null;',
    '}',
  ].join("\n");
  assert.deepEqual(httpRouteSites("Root.cs", source), [
    {pathname: "/", line: 1}, {method: "GET", pathname: "/live", line: 5},
    {method: "GET", pathname: "/absolute", line: 9},
  ]);
});

test("scores whole segments with explicit method priority and a bounded conflict penalty", () => {
  const query = parseHttpIntent("POST /work-orders/{orderId}")!;
  const neutral = {pathname: query.pathname, line: 1};
  const exact = {...neutral, method: "POST"};
  const conflict = {...neutral, method: "GET"};
  const child = {...exact, pathname: `${query.pathname}/notes`};
  const unrelated = {...exact, pathname: "/other/:param"};
  assert.deepEqual([
    scoreHttpRoutes(query, [exact, conflict]), scoreHttpRoutes(query, [neutral, conflict]),
    scoreHttpRoutes(query, [child, unrelated]), scoreHttpRoutes(query, []),
    scoreHttpRoutes(query, [conflict]), scoreHttpRoutes(parseHttpIntent("/work-orders/:id")!, [conflict]),
    scoreHttpRoutes(query, Array(200).fill(exact)),
  ], [3, 2, 0, 0, -1, 2, 3]);
});
