import io
import json
import os
import tempfile
import threading
import unittest
from urllib.error import HTTPError
from unittest.mock import patch
from urllib.request import Request, urlopen

import web_search
from models_catalog import records_from_api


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

    def test_price(self):
        items = records_from_api([{"id":"a/test@free", "token_multiplier":0}, {"id":"a/new"},
                                  {"id":"a/paid", "token_multiplier":"0.85"}], plan_info={"a/test":{"plan":"Free"}})
        self.assertEqual([i['mult'] for i in items], [0, None, 0.85])
        self.assertEqual(items[0]['tier'], 'Free')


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
                            BASE='http://localhost/v1', MODELS=[], MODEL_MAP={}, IMG_IDS=set()), patch.object(
                self.chat.urllib.request, 'urlopen', side_effect=[prices(1), prices(0), OSError('offline')]) as get:
            self.chat.refresh_models(force=True)
            self.assertEqual(self.chat.visit_models()['models'][0]['mult'], 1)
            self.assertEqual(self.chat.visit_models()['models'][0]['mult'], 0)
            cached = self.chat.visit_models()
            self.assertTrue(cached['stale'])
            self.assertEqual(cached['models'][0]['mult'], 0)
            self.assertEqual(get.call_count, 3)
