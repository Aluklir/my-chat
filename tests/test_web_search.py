import io
import json
import os
import tempfile
import threading
import unittest
from datetime import datetime, timezone
from urllib.error import HTTPError
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, urlopen

import web_search
from models_catalog import model_health_snapshot, records_from_api


RESULT = {"query": "Python", "source": "DuckDuckGo", "results": [
    {"url": "https://example.org/", "title": "Python", "snippet": "test datum 31415"}
]}


def response(data, stream=False):
    if stream:
        body = ''.join('data: ' + json.dumps(item) + '\n\n' for item in data) + 'data: [DONE]\n\n'
    else:
        body = json.dumps(data)
    reply = io.BytesIO(body.encode())
    reply.headers = {"Content-Type": "text/event-stream" if stream else "application/json"}
    return reply


class SearchTests(unittest.TestCase):
    def test_ddg(self):
        rows = web_search.parse_duck(b"""
            <a class='result-link' href='https://invalid.org/'>No snippet</a>
            <a href='//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2F&amp;rut=1' class='result-link'>A &amp; B</a>
            <td class='result-snippet'>Text <b>about</b> B</td>
            <a class='result__a' href='javascript:alert(1)'>No</a><a class='result__snippet'>Unsafe</a>
            <a class='result__a' href='https://example.org/'>Duplicate</a><a class='result__snippet'>Duplicate</a>""")
        self.assertEqual(web_search.clean_results(rows), [
            {"title": "A & B", "url": "https://example.org/", "snippet": "Text about B"}])

    def test_bing_fallback(self):
        rss = b'<rss><channel><item><title>X</title><link>https://x.org</link><description>yes</description></item></channel></rss>'
        with patch.object(web_search, "urlopen", side_effect=[io.BytesIO(b'<html>Blocked</html>'), io.BytesIO(rss)]) as get:
            self.assertEqual(web_search.search("Python")["results"][0]["snippet"], "yes")
            self.assertNotIn("Authorization", get.call_args.args[0].headers)
        with patch.object(web_search, "urlopen", side_effect=OSError):
            with self.assertRaisesRegex(ValueError, "не вернул"):
                web_search.search("Python")

    def test_modes(self):
        def mode(text, choice="auto"):
            return web_search.search_mode([{"role":"user", "content":"найди старое"},
                                           {"role":"user", "content":text}], choice, "demo_secret")
        self.assertEqual(mode("Найди в интернете Python"), ("direct", "Python"))
        self.assertEqual(mode("Без интернета расскажи новости")[0], "off")
        self.assertEqual(mode("погода в Киеве", "off")[0], "off")
        self.assertEqual(mode("объясни рекурсию")[0], "tool")
        self.assertEqual(mode("Ты можешь искать в интернете?")[0], "tool")
        self.assertEqual(mode("Python", "always"), ("direct", "Python"))
        self.assertEqual(mode("найди demo_secret")[1], "")
        self.assertEqual(mode([{"type":"local_file","id":"file"}])[0], "off")
        self.assertEqual(mode([{"type":"text","text":"Поищи Python"},{"type":"local_file","id":"file"}]), ("direct", "Python"))

    def test_followup_and_retry(self):
        messages = [
            {"role": "user", "content": "Расскажи про Cyberpunk 2077"},
            {"role": "assistant", "content": "См. Яндекс [1] и ТЭК-Торг [2]"},
            {"role": "user", "content": "А что в патче 2.5?"},
        ]
        for mode in ("auto", "always"):
            self.assertEqual(web_search.search_mode(messages, mode, ""),
                             ("direct", "Cyberpunk 2077 А что в патче 2.5?"))
        messages.append({"role": "user", "content": "Поищи ещё раз"})
        self.assertEqual(web_search.search_mode(messages, "auto", ""),
                         ("direct", "Cyberpunk 2077 А что в патче 2.5?"))
        messages.append({"role": "user", "content": "Найди скрытые изменения"})
        self.assertEqual(web_search.search_mode(messages, "auto", ""),
                         ("direct", "Cyberpunk 2077 2.5 скрытые изменения"))

    def test_topic_change_and_limits(self):
        def query(*texts):
            messages = [{"role": "user", "content": t} for t in texts]
            return web_search.search_mode(messages, "auto", "")[1]
        self.assertEqual(query("Cyberpunk 2077", "найди патч для minecraft"), "патч для minecraft")
        self.assertEqual(query("Cyberpunk 2077 2.4", "Найди патч 2.5"), "Cyberpunk 2077 патч 2.5")
        self.assertEqual(query("Cyberpunk 2077 патч 2.5", "Поищи в интернете"), "Cyberpunk 2077 патч 2.5")
        self.assertEqual(query("Cyberpunk 2077 патч 2.5", "Поищи ещё раз"), "Cyberpunk 2077 патч 2.5")
        self.assertEqual(query("Cyberpunk 2077", "проблема с ласт обновой"), "Cyberpunk 2077 проблема с ласт обновой")
        self.assertEqual(query("Cyberpunk 2077", "Найди всё про патч 2.5"), "Cyberpunk 2077 всё про патч 2.5")
        self.assertEqual(query("Cyberpunk 2077", "Найди погоду в Киеве"), "погоду в Киеве")
        self.assertEqual(query("Найди патч 2.5"), "патч 2.5")
        self.assertEqual(query("Cyberpunk 2077", "нет " * 100, "Найди патч 2.5"), "патч 2.5")
        self.assertEqual(query("Cyberpunk 2077", "Найди " + "X " * 200), ("X " * 120).strip())

    def test_context_privacy(self):
        latest = {"role": "user", "content": "Найди патч 2.5"}
        for prior in ("Без поиска Cyberpunk 2077", "Cyberpunk 2077 demo_secret", "sk-abcdef12345",
                      "mail@example.org", "пароль: hello", "Файл «report»: Cyberpunk 2077",
                      [{"type": "local_file", "id": "example"}], "Мой адрес Лесная 14"):
            with self.subTest(prior=prior):
                messages = [{"role": "system", "content": "secret"}, {"role": "user", "content": prior},
                            {"role": "assistant", "content": "OtherGame 2026"}, latest]
                self.assertEqual(web_search.search_mode(messages, "auto", "demo_secret"),
                                 ("direct", "патч 2.5"))
        prior = [{"type": "text", "text": "Cyberpunk 2077\nФайл «memo»: hidden text"},
                 {"type": "local_file", "id": "secret"}]
        messages = [{"role": "user", "content": prior}, latest]
        self.assertEqual(web_search.search_mode(messages, "auto", ""), ("direct", "Cyberpunk 2077 патч 2.5"))
        self.assertEqual(web_search.search_mode(messages, "off", ""), ("off", ""))
        for text, expected in (("Не ищи патч", ("off", "")), ("Найди пароль: hello", ("direct", ""))):
            latest["content"] = text
            self.assertEqual(web_search.search_mode(messages, "always", ""), expected)

    def test_links_and_quotes_are_not_search_terms(self):
        latest = {"role": "user", "content": "> Чужой ответ [1]\nНайди патч 2.5 [2]\nhttps://example.org/..."}
        messages = [{"role": "user", "content": "Cyberpunk 2077"}, latest]
        self.assertEqual(web_search.search_mode(messages, "auto", ""), ("direct", "Cyberpunk 2077 патч 2.5"))

    def test_price(self):
        items = records_from_api([{"id":"a/test@free", "token_multiplier":0}, {"id":"a/new"},
                                  {"id":"a/paid", "token_multiplier":"0.85"}], plan_info={"a/test":{"plan":"Free"}})
        self.assertEqual([i['mult'] for i in items], [0, None, 0.85])
        self.assertEqual(items[0]['tier'], 'Free')

    def test_route_status_is_independent_of_access_and_other_variants(self):
        items = records_from_api([
            {"id": "a/test", "is_available": True, "route": {"status": "operational"}},
            {"id": "a/test@pool", "is_available": True, "route": {"status": "degraded"}},
            {"id": "a/test@old", "is_available": False, "route": {"status": "unknown"}},
            {"id": "a/test@new", "is_available": True},
            {"id": "a/test@bad", "is_available": "false", "route": {"status": {}}},
        ], previous={"a/test@new": {"route_status": "operational"}})
        self.assertEqual([(i["available"], i["route_status"]) for i in items], [
            (True, "operational"), (True, "degraded"), (False, "unknown"), (True, None), (None, None),
        ])


class ModelHealthTests(unittest.TestCase):
    def test_channel_traffic_and_aggregate(self):
        routes = [{"id": "a/test@" + name, "route": {"base_model": "a/test"}}
                  for name in ("live", "off", "probe", "idle")]
        payload = {
            "period": "24h", "generated_at": "2026-12-20T14:10:00Z",
            "models": [{"id": "a/test"}, {"id": "a/skip", "uptime_skipped": True},
                       {"id": "a/slow"}, {"id": "a/new"}] + routes,
            "health": {"a/test": {"status": "outage"},
                       "a/slow": {"status": "healthy", "last_request_sample": 20, "last_request_failures": 5}},
            "timeline": {"a/test": [[12, 4, 100], [20, 12, 100], [2, 2, 100]],
                         "a/test@live": [[2, 1, 100], [8, 0, 200]],
                         "a/test@off": [[4, 2, 125], None],
                         "a/test@probe": [[1, 1, 80, 1, 1]],
                         "a/test@idle": [[5, 0, 100], None, None]},
        }
        now = datetime(2026, 12, 20, 14, 10, tzinfo=timezone.utc).timestamp()
        stats = model_health_snapshot(payload, now)["models"]
        self.assertEqual(stats["a/test@live"], {"status": "operational", "requests": 10,
                                               "errors": 1, "latency_ms": 180, "availability": 0.5})
        self.assertEqual(stats["a/test"]["status"], "operational")
        self.assertAlmostEqual(stats["a/test"]["availability"], 2 / 3)
        self.assertEqual(stats["a/test"]["requests"], 34)
        self.assertEqual(stats["a/test@off"]["status"], "outage")
        self.assertEqual(stats["a/test@probe"]["status"], "degraded")
        self.assertEqual(stats["a/test@probe"]["availability"], 1)
        self.assertEqual(stats["a/test@idle"]["status"], "idle")
        self.assertEqual(stats["a/skip"]["status"], "skipped")
        self.assertEqual(stats["a/slow"]["status"], "degraded")
        self.assertEqual(stats["a/new"]["status"], "idle")
        with self.assertRaises(ValueError):
            model_health_snapshot(payload, now + 600)


class ChatTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        with patch.dict(os.environ, CHAT_DATA=tmp.name, ROUTMY_API_KEY='test-only'):
            import chat
        cls.chat = chat
        cls.server = chat.ThreadingHTTPServer(('127.0.0.1', 0), chat.Handler)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.addClassCleanup(cls.server.server_close)
        cls.addClassCleanup(cls.server.shutdown)
        cls.base = 'http://127.0.0.1:%s' % cls.server.server_port

    def ask(self, query, mode='auto', **options):
        body = {"model": "openai/gpt-6-sol", "messages": [{"role":"system", "content":"persona"},
                {"role":"user", "content":query}], "web_search":mode, **options}
        with urlopen(Request(self.base+'/api/chat', data=json.dumps(body).encode(),
                             headers={'Content-Type':'application/json'}), timeout=5) as r:
            return [json.loads(line[6:]) for line in r if line.startswith(b'data: {')]

    def test_effort_and_usage(self):
        usage = {"completion_tokens": 9, "completion_tokens_details": {"reasoning_tokens": 6}}
        reply = [{"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]},
                 {"choices":[], "usage":usage}]
        with patch.object(self.chat, 'BASE', 'https://api.rout.my/v1'), patch.object(
                self.chat, 'upstream', side_effect=lambda *args: response(reply, True)) as api:
            for value in ('auto', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'):
                with self.subTest(effort=value):
                    result = self.ask('2+2', 'off', reasoning_effort=value)
                    payload = api.call_args.args[1]
                    if value == 'auto':
                        self.assertNotIn('reasoning_effort', payload)
                    else:
                        self.assertEqual(payload['reasoning_effort'], value)
                    self.assertTrue(payload['stream_options']['include_usage'])
                    self.assertEqual(result[-1]['usage'], usage)

    def test_invalid_effort_does_not_start_search_or_chat(self):
        with patch.object(web_search, 'search') as search, patch.object(self.chat, 'upstream') as api:
            for value in (None, 5, [], {}, 'ultra', 'HIGH'):
                with self.assertRaises(HTTPError) as error:
                    self.ask('найди Python', reasoning_effort=value)
                with error.exception as exc:
                    self.assertEqual(exc.code, 400)
            search.assert_not_called()
            api.assert_not_called()

    def test_rejected_effort_does_not_retry(self):
        rejected = HTTPError('https://example.org/', 400, 'bad request', {},
                             io.BytesIO(b'reasoning_effort unsupported with tools'))
        with patch.object(self.chat, 'upstream', side_effect=rejected) as api:
            with self.assertRaises(HTTPError) as error:
                self.ask('2+2', reasoning_effort='max')
            with error.exception as exc:
                self.assertEqual(exc.code, 400)
                self.assertIn('Авто', str(json.load(exc)))
            api.assert_called_once()

    def test_image_has_no_effort(self):
        with patch.object(self.chat.Handler, 'image', autospec=True,
                          side_effect=lambda handler, model, messages: handler.json(200, {})) as image:
            self.ask('рисунок', model='google/gemini-3-pro-image', reasoning_effort='high')
            image.assert_called_once()

    def test_tool_roundtrip(self):
        call = [{"choices":[{"delta":{"tool_calls":[part]}}]} for part in [
            {"index":0,"id":"call1","function":{"name":"web_search","arguments":'{"que'}},
            {"index":0,"function":{"arguments":'ry":"Python"}'}}]]
        reply = {"choices":[{"message":{"content":"31415 [1]"},"finish_reason":"stop"}]}
        with patch.object(web_search, 'search', return_value=RESULT) as search, patch.object(
                self.chat, 'upstream', side_effect=[response(call, True), response(reply)]) as api:
            events = self.ask('Проверь Python', reasoning_effort='medium')
            search.assert_called_once_with('Python')
            self.assertEqual(api.call_count, 2)
            for request in api.call_args_list:
                self.assertEqual(request.args[1]['reasoning_effort'], 'medium')
            final = api.call_args.args[1]
            self.assertNotIn('tools', final)
            self.assertEqual(final['messages'][-1]['tool_call_id'], 'call1')
            self.assertEqual(final['messages'][-1]['role'], 'tool')
            self.assertIn('31415', final['messages'][-1]['content'])
            self.assertEqual(events[1]['sources'][0]['url'], 'https://example.org/')
            self.assertEqual(events[-1]['choices'][0]['delta']['content'], '31415 [1]')

    def test_followup_skips_unrelated_results(self):
        messages = [{"role": "user", "content": "Какие новости про Cyberpunk 2077?"},
                    {"role": "assistant", "content": "Уточните версию."},
                    {"role": "user", "content": "Найди в интернете все изменения патча 2.5"}]
        unrelated = b'<a class="result-link" href="https://example.org/">Yandex</a><td class="result-snippet">TEK-Torg</td>'
        rss = (b'<rss><channel><item><title>Cyberpunk 2077</title><link>https://example.org/patch</link>'
               b'<description>Patch notes</description></item></channel></rss>')
        query = "Cyberpunk 2077 все изменения патча 2.5"
        with patch.object(web_search, "urlopen", side_effect=[io.BytesIO(unrelated), io.BytesIO(rss)]) as get, patch.object(
                self.chat, "upstream", return_value=response([{"choices":[{"delta":{"content":"ok"}}]}], True)) as api:
            events = self.ask("", messages=messages, reasoning_effort="high")
            self.assertEqual(len(get.call_args_list), 2)
            for request in get.call_args_list:
                self.assertEqual(parse_qs(urlsplit(request.args[0].full_url).query)["q"], [query])
                self.assertNotIn("Authorization", request.args[0].headers)
            self.assertEqual(events[1]["searchQuery"], query)
            self.assertEqual(events[1]["searchProvider"], "Bing")
            self.assertEqual(events[1]["sources"][0]["title"], "Cyberpunk 2077")
            api.assert_called_once()
            payload = api.call_args.args[1]
            self.assertEqual(payload["reasoning_effort"], "high")
            self.assertIn("Patch notes", payload["messages"][-1]["content"])
            self.assertNotIn("Yandex", payload["messages"][-1]["content"])

    def test_direct_and_off(self):
        reply = [{"choices":[{"delta":{"content":"ok"}}]}]
        with patch.object(web_search, 'search', return_value=RESULT) as search, patch.object(
                self.chat, 'upstream', side_effect=[response(reply, True),response(reply, True)]) as api:
            self.ask('найди Python')
            payload = api.call_args.args[1]
            self.assertNotIn('reasoning_effort', payload)
            self.assertNotIn('tools', payload)
            self.assertIn('persona', payload['messages'][0]['content'])
            self.assertNotIn('31415', payload['messages'][0]['content'])
            self.assertIn('31415', payload['messages'][-1]['content'])
            self.assertEqual(self.ask('найди Python','off'),reply)
            self.assertNotIn('tools', api.call_args.args[1])
            search.assert_called_once_with('Python')

    def test_failure_is_visible(self):
        with patch.object(web_search, 'search', side_effect=ValueError('no results')), patch.object(self.chat, 'upstream') as api:
            self.assertEqual(self.ask('найди Python')[-1]['error']['message'],'no results')
            api.assert_not_called()

    def test_rejected_tools_do_not_break_plain_chat(self):
        rejected = HTTPError('https://example.org/', 400, 'bad request', {}, io.BytesIO(b'tools unsupported'))
        reply = {"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}
        with patch.object(self.chat, 'upstream', side_effect=[rejected,response(reply)]) as api:
            events = self.ask('Объясни рекурсию')
            self.assertIn('searchWarning', events[0])
            self.assertNotIn('tools', api.call_args.args[1])
            self.assertEqual(events[-1]['choices'][0]['delta']['content'], 'ok')

    def test_visit_prices(self):
        def prices(n):
            return response({'data':[{'id':'a/new','token_multiplier':n}]})
        with patch.multiple(self.chat, MODEL_SOURCE='bundled', MODEL_FIRST_PAGE=True, MODEL_LAST_REFRESH=0,
                            MODEL_NEXT_POLL=0, MODEL_IDS=set(), BASE='http://localhost/v1',
                            MODELS=[], MODEL_MAP={}, IMG_IDS=set()), patch.object(
                self.chat.urllib.request, 'urlopen', side_effect=[prices(1), prices(0), OSError('offline')]) as get:
            self.chat.refresh_models(force=True)
            self.assertEqual(self.chat.visit_models()['models'][0]['mult'], 1)
            self.assertEqual(self.chat.visit_models()['models'][0]['mult'], 0)
            cached = self.chat.visit_models()
            self.assertTrue(cached['stale'])
            self.assertEqual(cached['models'][0]['mult'], 0)
            self.assertEqual(get.call_count, 3)

    def test_model_poll_shares_results_and_recovers(self):
        def catalog(status):
            return response({"data": [{"id": "a/test", "is_available": True,
                                       "route": {"status": status}, "token_multiplier": 2}]})

        def get_models(query):
            with urlopen(self.base + "/api/models?" + query, timeout=5) as reply:
                return json.load(reply)

        with patch.multiple(self.chat, MODEL_SOURCE="bundled", MODEL_FIRST_PAGE=True, MODEL_LAST_REFRESH=0,
                            MODEL_NEXT_POLL=0, MODEL_IDS=set(), BASE="http://localhost/v1",
                            MODELS=[], MODEL_MAP={}, IMG_IDS=set()), patch.object(
                self.chat.urllib.request, "urlopen", side_effect=[catalog("degraded"), OSError("offline"),
                                                                 catalog("operational")]) as get:
            self.chat.refresh_models(force=True)
            initial = get_models("visit=1")
            self.assertEqual(initial["models"][0]["route_status"], "degraded")
            self.assertGreater(initial["updated"], 0)
            self.assertTrue(0 < initial["poll_after"] <= self.chat.MODEL_POLL_SECONDS)
            self.assertEqual(get_models("poll=1")["updated"], initial["updated"])
            self.assertEqual(get.call_count, 1)
            self.chat.MODEL_NEXT_POLL = 0
            cached = get_models("poll=1")
            self.assertTrue(cached["stale"])
            self.assertEqual(cached["updated"], initial["updated"])
            self.assertIsNone(cached["models"][0]["route_status"])
            self.assertIsNone(cached["models"][0]["available"])
            self.assertEqual(cached["models"][0]["mult"], 2)
            self.assertTrue(get_models("poll=1")["stale"])
            self.assertEqual(get.call_count, 2)
            fresh = get_models("visit=1")
            self.assertFalse(fresh["stale"])
            self.assertEqual(fresh["models"][0]["route_status"], "operational")
            self.assertEqual(get.call_count, 3)

    def test_health_is_separate_from_access_and_catalog(self):
        model = "google/gemini-3.8-flash"
        entries = [{"id": model, "is_available": True, "endpoints": ["v1/chat/completions"]},
                   {"id": "a/voice", "endpoints": ["v1/audio/speech"]}]
        snapshot = {"period": "24h", "generated_at": datetime.now(timezone.utc).isoformat(),
                    "models": [{"id": model}, {"id": "a/voice"}, {"id": "a/monitored"}],
                    "health": {model: {"status": "outage", "last_request_sample": 20,
                                       "last_request_failures": 20}}, "timeline": {}}
        with patch.multiple(self.chat, MODEL_SOURCE="bundled", MODEL_FIRST_PAGE=True, MODEL_LAST_REFRESH=0,
                            MODEL_NEXT_POLL=0, MODEL_IDS=set(), BASE="https://api.rout.my/v1",
                            MODELS=[], OTHER_MODELS=[], MODEL_MAP={}, IMG_IDS=set(), MODEL_HEALTH=None), patch.object(
                self.chat, "load_public_plans", return_value={}), patch.object(
                self.chat.urllib.request, "urlopen", side_effect=[
                    response({"data": entries}), response(snapshot),
                    response({"data": entries}), OSError("offline"),
                    OSError("catalog offline"), response(snapshot)]) as get:
            initial = self.chat.visit_models()
            self.assertTrue(initial["models"][0]["available"])
            self.assertEqual(initial["models"][0]["health"]["status"], "outage")
            self.assertEqual({m["id"] for m in initial["other"]}, {"a/voice", "a/monitored"})
            self.assertEqual(set(self.chat.MODEL_MAP), {model})
            self.assertIn("Authorization", get.call_args_list[0].args[0].headers)
            self.assertNotIn("Authorization", get.call_args_list[1].args[0].headers)
            with urlopen(self.base + "/api/models/status", timeout=5) as reply:
                status = json.load(reply)
            self.assertEqual(status["count"], 1)
            self.assertEqual(status["catalog_count"], 3)
            self.assertEqual(status["health_count"], 3)
            self.assertEqual(status["health_updated"], initial["health_updated"])
            without_health = self.chat.visit_models()
            self.assertFalse(without_health["stale"])
            self.assertTrue(without_health["health_unavailable"])
            self.assertIsNone(without_health["models"][0]["health"])
            without_catalog = self.chat.visit_models()
            self.assertTrue(without_catalog["stale"])
            self.assertIsNone(without_catalog["models"][0]["available"])
            self.assertEqual(without_catalog["models"][0]["health"]["status"], "outage")

    def test_startup_cache_does_not_report_old_status(self):
        saved = {"updated": 123456, "models": [{"id": "a/test", "available": True,
                                               "route_status": "operational", "live": True}]}
        with patch.multiple(self.chat, MODEL_SOURCE="bundled", MODEL_FIRST_PAGE=True, MODEL_LAST_REFRESH=0,
                            MODEL_NEXT_POLL=0, MODELS=[], MODEL_MAP={}, IMG_IDS=set()), patch.object(
                self.chat, "_read_model_cache", return_value=saved), patch.object(
                self.chat.urllib.request, "urlopen", side_effect=OSError("offline")):
            cached = self.chat.visit_models()
            self.assertTrue(cached["stale"])
            self.assertEqual(cached["updated"], saved["updated"])
            model = cached["models"][0]
            self.assertIsNone(model["available"])
            self.assertIsNone(model["route_status"])
            self.assertFalse(model["live"])
