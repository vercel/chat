# message log

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","context_team_id":"T00FAKE00AA","context_enterprise_id":null,"api_app_id":"A00FAKEAPP01","event":{"type":"message","user":"U00FAKEUSER1","ts":"1766458026.240809","client_msg_id":"66cc9473-12a2-4934-bd57-301917883ae3","text":"<@U00FAKEBOT01> 1","team":"T00FAKE00AA","blocks":[{"type":"rich_text","block_id":"jEztr","elements":[{"type":"rich_text_section","elements":[{"type":"user","user_id":"U00FAKEBOT01"},{"type":"text","text":" 1"}]}]}],"channel":"C00FAKECHAN1","event_ts":"1766458026.240809","channel_type":"channel"},"type":"event_callback","event_id":"Ev0A4QA0FC8P","event_time":1766458026,"authorizations":[{"enterprise_id":null,"team_id":"T00FAKE00AA","user_id":"U00FAKEBOT01","is_bot":true,"is_enterprise_install":false}],"is_ext_shared_channel":false,"event_context":"4-eyJldCI6Im1lc3NhZ2UiLCJ0aWQiOiJUMDNTSDdHMDFHVSIsImFpZCI6IkEwQTVGVVhQMUVEIiwiY2lkIjoiQzBBNTExTUJDVVcifQ"}'
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","api_app_id":"A00FAKEAPP01","event":{"type":"app_mention","user":"U00FAKEUSER1","ts":"1766458026.240809","client_msg_id":"66cc9473-12a2-4934-bd57-301917883ae3","text":"<@U00FAKEBOT01> 1","team":"T00FAKE00AA","blocks":[{"type":"rich_text","block_id":"jEztr","elements":[{"type":"rich_text_section","elements":[{"type":"user","user_id":"U00FAKEBOT01"},{"type":"text","text":" 1"}]}]}],"channel":"C00FAKECHAN1","event_ts":"1766458026.240809"},"type":"event_callback","event_id":"Ev0A602NNCQG","event_time":1766458026,"authorizations":[{"enterprise_id":null,"team_id":"T00FAKE00AA","user_id":"U00FAKEBOT01","is_bot":true,"is_enterprise_install":false}],"is_ext_shared_channel":false,"event_context":"4-eyJldCI6ImFwcF9tZW50aW9uIiwidGlkIjoiVDAzU0g3RzAxR1UiLCJhaWQiOiJBMEE1RlVYUDFFRCIsImNpZCI6IkMwQTUxMU1CQ1VXIn0"}'
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: `{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","context_team_id":"T00FAKE00AA","context_enterprise_id":null,"api_app_id":"A00FAKEAPP01","event":{"type":"message","user":"U00FAKEBOT01","ts":"1766458029.244159","bot_id":"B00FAKEBOT01","app_id":"A00FAKEAPP01","text":"Thanks for mentioning me! I'm now listening to this thread.\\n\\n_Connected via slack_","team":"T00FAKE00AA","bot_profile":{"id":"B00FAKEBOT01","deleted":false,"name":"Chat SDK ExampleBot","updated":1766422444,"app_id":"A00FAKEAPP01","user_id":"U00FAKEBOT01","icons":{"image_36":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/bot_36.png","image_48":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/bot_48.png","image_72":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/service_72.png"},"team_id":"T00FAKE00AA"},"thread_ts":"1766458026.240809","parent_user_id":"U00FAKEUSER1","blocks":[{"type":"rich_text","block_id":"X+Z","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"Thanks for mentioning me! I'm now listening to this thread.\\n\\n"},{"type":"text","text":"Connected via slack","style":{"italic":true}}]}]}],"channel":"C00FAKECHAN1","event_ts":"1766458029.244159","channel_type":"channel"},"type":"event_callback","event_id":"Ev0A52AALLMB","event_time":1766458029,"authorizations":[{"enterprise_id":null,"team_id":"T00FAKE00AA","user_id":"U00FAKEBOT01","is_bot":true,"is_enterprise_install":false}],"is_ext_shared_channel":false,"event_context":"4-eyJldCI6Im1lc3NhZ2UiLCJ0aWQiOiJUMDNTSDdHMDFHVSIsImFpZCI6IkEwQTVGVVhQMUVEIiwiY2lkIjoiQzBBNTExTUJDVVcifQ"}`
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","context_team_id":"T00FAKE00AA","context_enterprise_id":null,"api_app_id":"A00FAKEAPP01","event":{"type":"message","user":"U00FAKEUSER1","ts":"1766458031.859009","client_msg_id":"5c2a0202-609a-4fcb-ad51-926b1d18c012","text":"2","team":"T00FAKE00AA","thread_ts":"1766458026.240809","parent_user_id":"U00FAKEUSER1","blocks":[{"type":"rich_text","block_id":"HiD03","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"2"}]}]}],"channel":"C00FAKECHAN1","event_ts":"1766458031.859009","channel_type":"channel"},"type":"event_callback","event_id":"Ev0A55NTKU2W","event_time":1766458031,"authorizations":[{"enterprise_id":null,"team_id":"T00FAKE00AA","user_id":"U00FAKEBOT01","is_bot":true,"is_enterprise_install":false}],"is_ext_shared_channel":false,"event_context":"4-eyJldCI6Im1lc3NhZ2UiLCJ0aWQiOiJUMDNTSDdHMDFHVSIsImFpZCI6IkEwQTVGVVhQMUVEIiwiY2lkIjoiQzBBNTExTUJDVVcifQ"}'
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","context_team_id":"T00FAKE00AA","context_enterprise_id":null,"api_app_id":"A00FAKEAPP01","event":{"type":"message","user":"U00FAKEBOT01","ts":"1766458031.632339","bot_id":"B00FAKEBOT01","app_id":"A00FAKEAPP01","text":"Processing...","team":"T00FAKE00AA","bot_profile":{"id":"B00FAKEBOT01","deleted":false,"name":"Chat SDK ExampleBot","updated":1766422444,"app_id":"A00FAKEAPP01","user_id":"U00FAKEBOT01","icons":{"image_36":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/bot_36.png","image_48":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/bot_48.png","image_72":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/service_72.png"},"team_id":"T00FAKE00AA"},"thread_ts":"1766458026.240809","parent_user_id":"U00FAKEUSER1","blocks":[{"type":"rich_text","block_id":"OR9","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"Processing..."}]}]}],"channel":"C00FAKECHAN1","event_ts":"1766458031.632339","channel_type":"channel"},"type":"event_callback","event_id":"Ev0A55NTR8M8","event_time":1766458031,"authorizations":[{"enterprise_id":null,"team_id":"T00FAKE00AA","user_id":"U00FAKEBOT01","is_bot":true,"is_enterprise_install":false}],"is_ext_shared_channel":false,"event_context":"4-eyJldCI6Im1lc3NhZ2UiLCJ0aWQiOiJUMDNTSDdHMDFHVSIsImFpZCI6IkEwQTVGVVhQMUVEIiwiY2lkIjoiQzBBNTExTUJDVVcifQ"}'
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","context_team_id":"T00FAKE00AA","context_enterprise_id":null,"api_app_id":"A00FAKEAPP01","event":{"type":"message","subtype":"message_changed","message":{"user":"U00FAKEBOT01","type":"message","edited":{"user":"B00FAKEBOT01","ts":"1766458033.000000"},"bot_id":"B00FAKEBOT01","app_id":"A00FAKEAPP01","text":"Just a little bit...","team":"T00FAKE00AA","bot_profile":{"id":"B00FAKEBOT01","app_id":"A00FAKEAPP01","user_id":"U00FAKEBOT01","name":"Chat SDK ExampleBot","icons":{"image_36":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/bot_36.png","image_48":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/bot_48.png","image_72":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/service_72.png"},"deleted":false,"updated":1766422444,"team_id":"T00FAKE00AA"},"thread_ts":"1766458026.240809","parent_user_id":"U00FAKEUSER1","blocks":[{"type":"rich_text","block_id":"LuPA","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"Just a little bit..."}]}]}],"ts":"1766458031.632339","source_team":"T00FAKE00AA","user_team":"T00FAKE00AA"},"previous_message":{"user":"U00FAKEBOT01","type":"message","ts":"1766458031.632339","bot_id":"B00FAKEBOT01","app_id":"A00FAKEAPP01","text":"Processing...","team":"T00FAKE00AA","bot_profile":{"id":"B00FAKEBOT01","app_id":"A00FAKEAPP01","user_id":"U00FAKEBOT01","name":"Chat SDK ExampleBot","icons":{"image_36":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/bot_36.png","image_48":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/bot_48.png","image_72":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/service_72.png"},"deleted":false,"updated":1766422444,"team_id":"T00FAKE00AA"},"thread_ts":"1766458026.240809","parent_user_id":"U00FAKEUSER1","blocks":[{"type":"rich_text","block_id":"ViZZ","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"Processing..."}]}]}]},"channel":"C00FAKECHAN1","hidden":true,"ts":"1766458033.001300","event_ts":"1766458033.001300","channel_type":"channel"},"type":"event_callback","event_id":"Ev0A53MVM13Q","event_time":1766458033,"authorizations":[{"enterprise_id":null,"team_id":"T00FAKE00AA","user_id":"U00FAKEBOT01","is_bot":true,"is_enterprise_install":false}],"is_ext_shared_channel":false,"event_context":"4-eyJldCI6Im1lc3NhZ2UiLCJ0aWQiOiJUMDNTSDdHMDFHVSIsImFpZCI6IkEwQTVGVVhQMUVEIiwiY2lkIjoiQzBBNTExTUJDVVcifQ"}'
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","context_team_id":"T00FAKE00AA","context_enterprise_id":null,"api_app_id":"A00FAKEAPP01","event":{"type":"message","subtype":"message_changed","message":{"user":"U00FAKEBOT01","type":"message","edited":{"user":"B00FAKEBOT01","ts":"1766458034.000000"},"bot_id":"B00FAKEBOT01","app_id":"A00FAKEAPP01","text":"Thanks for your message","team":"T00FAKE00AA","bot_profile":{"id":"B00FAKEBOT01","app_id":"A00FAKEAPP01","user_id":"U00FAKEBOT01","name":"Chat SDK ExampleBot","icons":{"image_36":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/bot_36.png","image_48":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/bot_48.png","image_72":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/service_72.png"},"deleted":false,"updated":1766422444,"team_id":"T00FAKE00AA"},"thread_ts":"1766458026.240809","parent_user_id":"U00FAKEUSER1","blocks":[{"type":"rich_text","block_id":"fFdi","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"Thanks for your message"}]}]}],"ts":"1766458031.632339","source_team":"T00FAKE00AA","user_team":"T00FAKE00AA"},"previous_message":{"user":"U00FAKEBOT01","type":"message","ts":"1766458031.632339","edited":{"user":"B00FAKEBOT01","ts":"1766458033.000000"},"bot_id":"B00FAKEBOT01","app_id":"A00FAKEAPP01","text":"Just a little bit...","team":"T00FAKE00AA","bot_profile":{"id":"B00FAKEBOT01","app_id":"A00FAKEAPP01","user_id":"U00FAKEBOT01","name":"Chat SDK ExampleBot","icons":{"image_36":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/bot_36.png","image_48":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/bot_48.png","image_72":"https:\\/\\/a.slack-edge.com\\/80588\\/img\\/plugins\\/app\\/service_72.png"},"deleted":false,"updated":1766422444,"team_id":"T00FAKE00AA"},"thread_ts":"1766458026.240809","parent_user_id":"U00FAKEUSER1","blocks":[{"type":"rich_text","block_id":"Vh6","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"Just a little bit..."}]}]}]},"channel":"C00FAKECHAN1","hidden":true,"ts":"1766458034.001400","event_ts":"1766458034.001400","channel_type":"channel"},"type":"event_callback","event_id":"Ev0A4QA0SJSK","event_time":1766458034,"authorizations":[{"enterprise_id":null,"team_id":"T00FAKE00AA","user_id":"U00FAKEBOT01","is_bot":true,"is_enterprise_install":false}],"is_ext_shared_channel":false,"event_context":"4-eyJldCI6Im1lc3NhZ2UiLCJ0aWQiOiJUMDNTSDdHMDFHVSIsImFpZCI6IkEwQTVGVVhQMUVEIiwiY2lkIjoiQzBBNTExTUJDVVcifQ"}'
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","api_app_id":"A00FAKEAPP01","event":{"type":"app_context_changed","channel":"D00FAKEDM001","user":"U00FAKEUSER1","context":{"entities":[{"type":"slack#/types/channel_id","value":"C00FAKECHAN1","team_id":"T00FAKE00AA"}]},"event_ts":"1771460500.111180"},"type":"event_callback","event_id":"Ev0AGENTCTX1","event_time":1771460500}'
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","api_app_id":"A00FAKEAPP01","event":{"type":"message","channel":"D00FAKEDM001","channel_type":"im","user":"U00FAKEUSER1","text":"summarize this","ts":"1771460600.222190","event_ts":"1771460600.222190","app_context":{"entities":[{"type":"slack#/types/message_context","value":{"message_ts":"1771460400.100100","channel_id":"C00FAKECHAN1"},"team_id":"T00FAKE00AA"}]}},"type":"event_callback","event_id":"Ev0AGENTFOLD1","event_time":1771460600}'
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","api_app_id":"A00FAKEAPP01","event":{"type":"app_home_opened","user":"U00FAKEUSER1","channel":"D00FAKEDM001","tab":"messages","event_ts":"1771460700.333100","context":{"entities":[{"type":"slack#/types/channel_id","value":"C00FAKECHAN1"}]}},"type":"event_callback","event_id":"Ev0AGENTHOME1","event_time":1771460700}'
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","api_app_id":"A00FAKEAPP01","event":{"type":"message","user":"USLACK","channel":"D00FAKEDM001","channel_type":"im","text":"<@U00FAKEUSER1> archived the channel <#C00FAKECHAN1>","ts":"1771460800.444100","event_ts":"1771460800.444100"},"type":"event_callback","event_id":"Ev0ASYSTEM01","event_time":1771460800}'
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","context_team_id":"T00FAKE00AA","context_enterprise_id":null,"api_app_id":"A00FAKEAPP01","event":{"type":"message","user":"U00FAKEUSER1","ts":"1786120899.208429","client_msg_id":"8f1c2d3e-45a6-47b8-9c0d-1e2f3a4b5c6d","text":"Which devices support remote firmware upgrades?","team":"T00FAKE00AA","blocks":[{"type":"rich_text","block_id":"tblQ1","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"Which devices support remote firmware upgrades?"}]}]}],"attachments":[{"id":1,"fallback":"[no preview available]","blocks":[{"type":"table","block_id":"pasted1","rows":[[{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"Manufacturer","style":{"bold":true}}]}]},{"type":"raw_text","text":"Identifier Listed"},{"type":"raw_text","text":"Units"}],[{"type":"raw_text","text":"Samsung"},{"type":"raw_text","text":"QB55C"},{"type":"raw_number","value":3}]]}]}],"channel":"C00FAKECHAN1","event_ts":"1786120899.208429","channel_type":"channel"},"type":"event_callback","event_id":"Ev0ATABLE001","event_time":1786120899,"authorizations":[{"enterprise_id":null,"team_id":"T00FAKE00AA","user_id":"U00FAKEBOT01","is_bot":true,"is_enterprise_install":false}],"is_ext_shared_channel":false}'
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","api_app_id":"A00FAKEAPP01","event":{"type":"agent_session_stopped","user":"U00FAKEUSER1","channel":"D00FAKEDM001","thread_ts":"1782234671.392669","streaming_message_ts":["1782234987.693923"],"event_ts":"1783536983.783769"},"type":"event_callback","event_id":"Ev0AGENTSTOP1","event_time":1783536983}'
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","api_app_id":"A00FAKEAPP01","event":{"type":"agent_session_title_changed","user":"U00FAKEUSER1","channel":"D00FAKEDM001","thread_ts":"1782234671.392669","previous_title":"Scuba diving research","title":"Bora Bora trip prep","event_ts":"1783536983.783769","team_id":"T00FAKE00AA"},"type":"event_callback","event_id":"Ev0AGENTTITLE1","event_time":1783536983}'
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","context_team_id":"T00FAKE00AA","context_enterprise_id":null,"api_app_id":"A00FAKEAPP01","event":{"type":"message","user":"U00FAKEUSER1","ts":"1787654321.123456","client_msg_id":"3d9b7c6a-21e0-4f5b-8a4d-9c8e7f6a5b4c","text":"Here you go:\\n```first line\\nsecond line```","team":"T00FAKE00AA","blocks":[{"type":"rich_text","block_id":"code1","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"Here you go:\\n"}]},{"type":"rich_text_preformatted","elements":[{"type":"text","text":"first line\\nsecond line"}],"border":0}]}],"channel":"C00FAKECHAN1","event_ts":"1787654321.123456","channel_type":"channel"},"type":"event_callback","event_id":"Ev0ACODEFNC1","event_time":1787654321,"authorizations":[{"enterprise_id":null,"team_id":"T00FAKE00AA","user_id":"U00FAKEBOT01","is_bot":true,"is_enterprise_install":false}],"is_ext_shared_channel":false}'
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","context_team_id":"T00FAKE00AA","context_enterprise_id":null,"api_app_id":"A00FAKEAPP01","event":{"type":"message","subtype":"bot_message","ts":"1786292411.318219","text":"","bot_id":"B00FAKEALRT1","username":"Sentry","icons":{"image_48":"https:\\/\\/avatars.slack-edge.com\\/sentry_48.png"},"attachments":[{"id":1,"color":"e03e2f","fallback":"[storefront] TypeError: cannot read property \'id\' of undefined","title":"TypeError: cannot read property \'id\' of undefined","title_link":"https:\\/\\/fake-org.sentry.io\\/issues\\/4501234567\\/?referrer=slack","text":"celery.app.trace in _trace_task\\n\\ncheckout\\/views.py in line 42","fields":[{"title":"Project","value":"storefront","short":true},{"title":"Environment","value":"production","short":true}],"footer":"STOREFRONT-8Q3","ts":1786292410,"mrkdwn_in":["text"]}],"channel":"C00FAKECHAN1","event_ts":"1786292411.318219","channel_type":"channel"},"type":"event_callback","event_id":"Ev0AALERT001","event_time":1786292411,"authorizations":[{"enterprise_id":null,"team_id":"T00FAKE00AA","user_id":"U00FAKEBOT01","is_bot":true,"is_enterprise_install":false}],"is_ext_shared_channel":false}'
}
```

The next `app_mention` carries a bot reference composed inside inline code. Slack stores it as a `user` element with `style.code` (captured via `conversations.history` and wrapped in the event envelope above, ids anonymized), and fires `app_mention` for it although the client renders it as code (the display name in monospace, not a mention pill). The adapter classifies it as `isMention: false`. Note that `text` is entity-escaped while rich text `text` elements are not.

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","api_app_id":"A00FAKEAPP01","event":{"type":"app_mention","user":"U00FAKEUSER1","ts":"1789637259.073259","client_msg_id":"9d1e2c6b-4f0a-4b7e-a4c1-2d8f7e6a5b30","text":"mrkdwn probe: the app imports `<@U00FAKEBOT01>/passport` and A &amp; B &lt;c&gt;","team":"T00FAKE00AA","blocks":[{"type":"rich_text","block_id":"5hP","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"mrkdwn probe: the app imports "},{"type":"user","user_id":"U00FAKEBOT01","style":{"code":true}},{"type":"text","text":"/passport","style":{"code":true}},{"type":"text","text":" and A & B <c>"}]}]}],"channel":"C00FAKECHAN1","event_ts":"1789637259.073259"},"type":"event_callback","event_id":"Ev0A6CODEREF1","event_time":1789637259,"authorizations":[{"enterprise_id":null,"team_id":"T00FAKE00AA","user_id":"U00FAKEBOT01","is_bot":true,"is_enterprise_install":false}],"is_ext_shared_channel":false,"event_context":"4-eyJldCI6ImFwcF9tZW50aW9uIiwidGlkIjoiVDAzU0g3RzAxR1UiLCJhaWQiOiJBMEE1RlVYUDFFRCIsImNpZCI6IkMwQTUxMU1CQ1VXIn0"}'
}
```

The next `app_mention` was sent from a Slack client with a file attached (`upload: false`). The blocks render a bot reference in inline code as a plain code-styled `text` element with no bot id, while `text` keeps the `<@U…>` token inside the code span, so Slack fires `app_mention` (captured via `conversations.replies` and wrapped in the event envelope above, ids, timestamps, and text anonymized, file metadata trimmed). The client steps that produce this shape are unknown. A mention formatted as code in the macOS desktop app is stored as plain text without the token, with or without a file. The adapter classifies this event as `isMention: false`.

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","api_app_id":"A00FAKEAPP01","event":{"type":"app_mention","user":"U00FAKEUSER1","ts":"1789700000.000100","client_msg_id":"7c2e9f4a-5b1d-4e8a-9f3c-6d2b1a0e8f71","text":"see `<@U00FAKEBOT01>` for setup","files":[{"id":"F00FAKEFILE1","mimetype":"image/png","filetype":"png","name":"screenshot.png"}],"upload":false,"team":"T00FAKE00AA","blocks":[{"type":"rich_text","block_id":"aB1cD","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"see "},{"type":"text","text":"@examplebot","style":{"code":true}},{"type":"text","text":" for setup"}]}]}],"channel":"C00FAKECHAN1","event_ts":"1789700000.000100"},"type":"event_callback","event_id":"Ev0AFILECODE1","event_time":1789700000,"authorizations":[{"enterprise_id":null,"team_id":"T00FAKE00AA","user_id":"U00FAKEBOT01","is_bot":true,"is_enterprise_install":false}],"is_ext_shared_channel":false}'
}
```

The next `app_mention` was posted through `chat.postMessage` with a `section` block and a separate fallback `text` (ids, timestamps, and text anonymized). Slack renders the block and fires `app_mention` for the token in its mrkdwn, although `text` has no token. The adapter classifies it as `isMention: true` and builds the message body from the block, so `message.text` is `@<bot name> please check the deploy`, not the fallback.

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","api_app_id":"A00FAKEAPP01","event":{"type":"app_mention","user":"U00FAKEUSER1","ts":"1789700000.000200","text":"New request","team":"T00FAKE00AA","blocks":[{"type":"section","block_id":"cD2eF","text":{"type":"mrkdwn","text":"<@U00FAKEBOT01> please check the deploy","verbatim":false}}],"channel":"C00FAKECHAN1","event_ts":"1789700000.000200"},"type":"event_callback","event_id":"Ev0ASECTION01","event_time":1789700000,"authorizations":[{"enterprise_id":null,"team_id":"T00FAKE00AA","user_id":"U00FAKEBOT01","is_bot":true,"is_enterprise_install":false}],"is_ext_shared_channel":false}'
}
```

The next two payloads have the shape of Slack's documented `app_uninstalled` and `tokens_revoked` examples, with sanitized ids. No captured uninstall traffic exists. A full uninstall sends both events in no guaranteed order; the `tokens_revoked` envelope carries no `authorizations`. The adapter dispatches `app_uninstalled` to `onUninstalled` and does not dispatch `tokens_revoked`.

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","api_app_id":"A00FAKEAPP01","event":{"type":"app_uninstalled"},"type":"event_callback","authorizations":[{"team_id":"T00FAKE00AA","user_id":"U00FAKEUSER1","is_bot":false,"is_enterprise_install":false}],"event_id":"Ev0UNINSTALL1","event_time":1789900000}'
}
```

```log
[chat-sdk:slack] Slack webhook raw body {
  body: '{"token":"xAbCdEfGhIjKlMnOpQrStUvW","team_id":"T00FAKE00AA","api_app_id":"A00FAKEAPP01","event":{"type":"tokens_revoked","tokens":{"oauth":["U00FAKEUSER1"],"bot":["U00FAKEBOT01"]}},"type":"event_callback","event_id":"Ev0REVOKED01","event_time":1789900000}'
}
```

## Composer lists

This message event comes from the reproduction in [issue #956](https://github.com/vercel/chat/issues/956), rather than a captured webhook. The `rich_text_list` elements preserve nesting that the bullet characters in `text` cannot express to a Markdown parser. The adapter produces a paragraph, a list with a nested item, and a final paragraph.

```json
{
  "type": "message",
  "channel": "D0123456789",
  "channel_type": "im",
  "user": "U0123456789",
  "username": "jane",
  "ts": "1726600000.000100",
  "text": "Steps:\n• one\n• two\n    ◦ nested\n<!here> and <!subteam^S0123456789|@devs>",
  "blocks": [{
    "type": "rich_text",
    "elements": [
      { "type": "rich_text_section", "elements": [{ "type": "text", "text": "Steps:" }] },
      { "type": "rich_text_list", "style": "bullet", "indent": 0, "elements": [
        { "type": "rich_text_section", "elements": [{ "type": "text", "text": "one" }] },
        { "type": "rich_text_section", "elements": [{ "type": "text", "text": "two" }] }
      ] },
      { "type": "rich_text_list", "style": "bullet", "indent": 1, "elements": [
        { "type": "rich_text_section", "elements": [{ "type": "text", "text": "nested" }] }
      ] },
      { "type": "rich_text_section", "elements": [
        { "type": "broadcast", "range": "here" },
        { "type": "text", "text": " and " },
        { "type": "usergroup", "usergroup_id": "S0123456789" }
      ] }
    ]
  }]
}
```

## Unlabeled user group mention

Slack sends a user group mention without a handle. `usergroups.list` supplies it.

```json
{
  "type": "message",
  "user": "U0123456789",
  "channel": "C0123456789",
  "ts": "1726600000.000200",
  "text": "cc <!subteam^S0123456789>",
  "blocks": [
    {
      "type": "rich_text",
      "elements": [
        {
          "type": "rich_text_section",
          "elements": [
            { "type": "text", "text": "cc " },
            { "type": "usergroup", "usergroup_id": "S0123456789" }
          ]
        }
      ]
    }
  ]
}
```

## User group updated

Slack sends `subteam_updated` when a group is renamed, disabled, or otherwise changed, and `subteam_created` with the same shape for a new group. Both need the `usergroups:read` scope. The adapter drops its cached handles for the workspace. This example follows the event shape in Slack's reference, trimmed to the fields that identify the group.

```json
{
  "type": "subteam_updated",
  "subteam": {
    "id": "S0123456789",
    "team_id": "T0123456789",
    "is_usergroup": true,
    "name": "Developers",
    "handle": "devs",
    "date_create": 1726500000,
    "date_update": 1726600000,
    "date_delete": 0,
    "users": ["U0123456789"],
    "user_count": 1
  },
  "event_ts": "1726600000.000300"

## Links in text over the parse limits

This `bot_message` event is a hand-written, representative example rather than a captured webhook. Its `text` is a digest with 129 labelled links. Each link becomes one `]` when the mrkdwn is converted to Markdown, which puts the message one over the limit of 128 closing brackets, so the adapter skips Markdown parsing. The adapter produces a single paragraph in which the `*` and `_` around the heading stay literal and every `<url|label>` token is a link node, with `&amp;` in the first URL decoded to `&` and the `mailto:` target kept.

```json
{
  "type": "message",
  "subtype": "bot_message",
  "ts": "1790000000.000100",
  "text": "*Weekly receipts digest* for _Example Co_\n127 receipts issued. <https://example.com/receipts?team=T00FAKE00AA&amp;week=42|View all receipts>\n• <https://example.com/r/1001|R-1001>\n• <https://example.com/r/1002|R-1002>\n• <https://example.com/r/1003|R-1003>\n• <https://example.com/r/1004|R-1004>\n• <https://example.com/r/1005|R-1005>\n• <https://example.com/r/1006|R-1006>\n• <https://example.com/r/1007|R-1007>\n• <https://example.com/r/1008|R-1008>\n• <https://example.com/r/1009|R-1009>\n• <https://example.com/r/1010|R-1010>\n• <https://example.com/r/1011|R-1011>\n• <https://example.com/r/1012|R-1012>\n• <https://example.com/r/1013|R-1013>\n• <https://example.com/r/1014|R-1014>\n• <https://example.com/r/1015|R-1015>\n• <https://example.com/r/1016|R-1016>\n• <https://example.com/r/1017|R-1017>\n• <https://example.com/r/1018|R-1018>\n• <https://example.com/r/1019|R-1019>\n• <https://example.com/r/1020|R-1020>\n• <https://example.com/r/1021|R-1021>\n• <https://example.com/r/1022|R-1022>\n• <https://example.com/r/1023|R-1023>\n• <https://example.com/r/1024|R-1024>\n• <https://example.com/r/1025|R-1025>\n• <https://example.com/r/1026|R-1026>\n• <https://example.com/r/1027|R-1027>\n• <https://example.com/r/1028|R-1028>\n• <https://example.com/r/1029|R-1029>\n• <https://example.com/r/1030|R-1030>\n• <https://example.com/r/1031|R-1031>\n• <https://example.com/r/1032|R-1032>\n• <https://example.com/r/1033|R-1033>\n• <https://example.com/r/1034|R-1034>\n• <https://example.com/r/1035|R-1035>\n• <https://example.com/r/1036|R-1036>\n• <https://example.com/r/1037|R-1037>\n• <https://example.com/r/1038|R-1038>\n• <https://example.com/r/1039|R-1039>\n• <https://example.com/r/1040|R-1040>\n• <https://example.com/r/1041|R-1041>\n• <https://example.com/r/1042|R-1042>\n• <https://example.com/r/1043|R-1043>\n• <https://example.com/r/1044|R-1044>\n• <https://example.com/r/1045|R-1045>\n• <https://example.com/r/1046|R-1046>\n• <https://example.com/r/1047|R-1047>\n• <https://example.com/r/1048|R-1048>\n• <https://example.com/r/1049|R-1049>\n• <https://example.com/r/1050|R-1050>\n• <https://example.com/r/1051|R-1051>\n• <https://example.com/r/1052|R-1052>\n• <https://example.com/r/1053|R-1053>\n• <https://example.com/r/1054|R-1054>\n• <https://example.com/r/1055|R-1055>\n• <https://example.com/r/1056|R-1056>\n• <https://example.com/r/1057|R-1057>\n• <https://example.com/r/1058|R-1058>\n• <https://example.com/r/1059|R-1059>\n• <https://example.com/r/1060|R-1060>\n• <https://example.com/r/1061|R-1061>\n• <https://example.com/r/1062|R-1062>\n• <https://example.com/r/1063|R-1063>\n• <https://example.com/r/1064|R-1064>\n• <https://example.com/r/1065|R-1065>\n• <https://example.com/r/1066|R-1066>\n• <https://example.com/r/1067|R-1067>\n• <https://example.com/r/1068|R-1068>\n• <https://example.com/r/1069|R-1069>\n• <https://example.com/r/1070|R-1070>\n• <https://example.com/r/1071|R-1071>\n• <https://example.com/r/1072|R-1072>\n• <https://example.com/r/1073|R-1073>\n• <https://example.com/r/1074|R-1074>\n• <https://example.com/r/1075|R-1075>\n• <https://example.com/r/1076|R-1076>\n• <https://example.com/r/1077|R-1077>\n• <https://example.com/r/1078|R-1078>\n• <https://example.com/r/1079|R-1079>\n• <https://example.com/r/1080|R-1080>\n• <https://example.com/r/1081|R-1081>\n• <https://example.com/r/1082|R-1082>\n• <https://example.com/r/1083|R-1083>\n• <https://example.com/r/1084|R-1084>\n• <https://example.com/r/1085|R-1085>\n• <https://example.com/r/1086|R-1086>\n• <https://example.com/r/1087|R-1087>\n• <https://example.com/r/1088|R-1088>\n• <https://example.com/r/1089|R-1089>\n• <https://example.com/r/1090|R-1090>\n• <https://example.com/r/1091|R-1091>\n• <https://example.com/r/1092|R-1092>\n• <https://example.com/r/1093|R-1093>\n• <https://example.com/r/1094|R-1094>\n• <https://example.com/r/1095|R-1095>\n• <https://example.com/r/1096|R-1096>\n• <https://example.com/r/1097|R-1097>\n• <https://example.com/r/1098|R-1098>\n• <https://example.com/r/1099|R-1099>\n• <https://example.com/r/1100|R-1100>\n• <https://example.com/r/1101|R-1101>\n• <https://example.com/r/1102|R-1102>\n• <https://example.com/r/1103|R-1103>\n• <https://example.com/r/1104|R-1104>\n• <https://example.com/r/1105|R-1105>\n• <https://example.com/r/1106|R-1106>\n• <https://example.com/r/1107|R-1107>\n• <https://example.com/r/1108|R-1108>\n• <https://example.com/r/1109|R-1109>\n• <https://example.com/r/1110|R-1110>\n• <https://example.com/r/1111|R-1111>\n• <https://example.com/r/1112|R-1112>\n• <https://example.com/r/1113|R-1113>\n• <https://example.com/r/1114|R-1114>\n• <https://example.com/r/1115|R-1115>\n• <https://example.com/r/1116|R-1116>\n• <https://example.com/r/1117|R-1117>\n• <https://example.com/r/1118|R-1118>\n• <https://example.com/r/1119|R-1119>\n• <https://example.com/r/1120|R-1120>\n• <https://example.com/r/1121|R-1121>\n• <https://example.com/r/1122|R-1122>\n• <https://example.com/r/1123|R-1123>\n• <https://example.com/r/1124|R-1124>\n• <https://example.com/r/1125|R-1125>\n• <https://example.com/r/1126|R-1126>\n• <https://example.com/r/1127|R-1127>\nQuestions? Email <mailto:billing@example.com|billing@example.com>",
  "bot_id": "B00FAKEBILL1",
  "username": "Billing",
  "channel": "C00FAKECHAN1",
  "event_ts": "1790000000.000100",
  "channel_type": "channel"
}
```

## Multiple selections in a modal

This trimmed example shows two selected projects and a cleared checkbox group. Slack sends an [empty array for cleared selections](https://docs.slack.dev/changelog/2020/09/01/full-state-on-view-submisson-and-block-actions) in both submissions and block actions.

```json
{
  "type": "view_submission",
  "user": { "id": "U123", "username": "alice" },
  "view": {
    "id": "V123",
    "callback_id": "deploy",
    "state": {
      "values": {
        "projects": {
          "projects": {
            "type": "multi_static_select",
            "selected_options": [{ "value": "web" }, { "value": "api" }]
          }
        },
        "options": {
          "options": { "type": "checkboxes", "selected_options": [] }
        }
      }
    }
  }
}
```
