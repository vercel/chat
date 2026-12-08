# message log

## SMS inbound text

```
AccountSid=AC000000000000000000000000000&Body=Hello+bot&From=%2B15551234567&MessageSid=SM00000000000000000000000000000&NumMedia=0&To=%2B15559876543
```

## RCS inbound text with ChannelMetadata

```
AccountSid=AC000000000000000000000000000&Body=Hello+from+RCS&ChannelMetadata=%7B%22type%22%3A%22rcs%22%7D&From=%2B15551234567&MessageSid=SM11111111111111111111111111111&NumMedia=0&To=%2B15559876543
```

## RCS button tap (ButtonPayload)

```
AccountSid=AC000000000000000000000000000&ButtonPayload=chat%3A%7B%22a%22%3A%22approve%22%2C%22v%22%3A%22prod%22%7D&ButtonText=Approve&ChannelMetadata=%7B%22type%22%3A%22rcs%22%7D&From=%2B15551234567&MessageSid=SM22222222222222222222222222222&To=%2B15559876543
```

## RCS location share

```
AccountSid=AC000000000000000000000000000&Address=1600+Amphitheatre+Parkway%2C+Mountain+View%2C+CA&Body=&ChannelMetadata=%7B%22type%22%3A%22rcs%22%7D&From=%2B15551234567&Label=Google+HQ&Latitude=37.4220936&Longitude=-122.0840897&MessageSid=SM33333333333333333333333333333&NumMedia=0&To=%2B15559876543
```

## Status callback with ChannelPrefix=rcs

```
AccountSid=AC000000000000000000000000000&ChannelPrefix=rcs&From=%2B15559876543&MessageSid=SM44444444444444444444444444444&MessageStatus=delivered&To=%2B15551234567
```

## Status callback with EventType=READ

```
AccountSid=AC000000000000000000000000000&ChannelPrefix=rcs&EventType=READ&From=%2B15559876543&MessageSid=SM55555555555555555555555555555&MessageStatus=read&To=%2B15551234567
```

## MMS inbound with media

```
AccountSid=AC000000000000000000000000000&Body=Check+this+photo&From=%2B15551234567&MediaContentType0=image%2Fjpeg&MediaUrl0=https%3A%2F%2Fapi.twilio.com%2F2010-04-01%2FAccounts%2FAC000000000000000000000000000%2FMessages%2FSM66666666666666666666666666666%2FMedia%2FME00000000000000000000000000000&MessageSid=SM66666666666666666666666666666&NumMedia=1&To=%2B15559876543
```

## SMS inbound text with SmsStatus=received

Twilio adds `SmsStatus=received` to inbound message requests. The parameter isn't in Twilio's webhook parameter reference, but it appears in captured SMS and WhatsApp requests.

```
AccountSid=AC000000000000000000000000000&ApiVersion=2010-04-01&Body=Hello+bot&From=%2B15551234567&MessageSid=SM77777777777777777777777777777&NumMedia=0&NumSegments=1&SmsMessageSid=SM77777777777777777777777777777&SmsSid=SM77777777777777777777777777777&SmsStatus=received&To=%2B15559876543
```

## MMS inbound with media and no caption

Built from the fields reported in [#1214](https://github.com/vercel/chat/issues/1214): `SmsStatus=received`, `NumMedia=1`, `MediaUrl0`, and an empty `Body`.

```
AccountSid=AC000000000000000000000000000&ApiVersion=2010-04-01&Body=&From=%2B15551234567&MediaContentType0=image%2Fjpeg&MediaUrl0=https%3A%2F%2Fapi.twilio.com%2F2010-04-01%2FAccounts%2FAC000000000000000000000000000%2FMessages%2FMM88888888888888888888888888888%2FMedia%2FME11111111111111111111111111111&MessageSid=MM88888888888888888888888888888&NumMedia=1&NumSegments=1&SmsMessageSid=MM88888888888888888888888888888&SmsSid=MM88888888888888888888888888888&SmsStatus=received&To=%2B15559876543
```

## WhatsApp location share

The location parameters come from Twilio's webhook parameter reference. The other parameters follow captured WhatsApp text messages, because no captured location request was available.

```
AccountSid=AC000000000000000000000000000&Address=500+Castro+St%2C+Mountain+View%2C+CA&ApiVersion=2010-04-01&Body=&From=whatsapp%3A%2B15551234567&Label=Cafe&Latitude=37.3893889&Longitude=-122.0832101&MessageSid=SM99999999999999999999999999999&NumMedia=0&NumSegments=1&ProfileName=Sam&SmsMessageSid=SM99999999999999999999999999999&SmsSid=SM99999999999999999999999999999&SmsStatus=received&To=whatsapp%3A%2B15559876543&WaId=15551234567
```

## WhatsApp quick-reply button tap

WhatsApp sends the button text in both `Body` and `ButtonText`.

```
AccountSid=AC000000000000000000000000000&ApiVersion=2010-04-01&Body=Approve&ButtonPayload=chat%3A%7B%22a%22%3A%22approve%22%2C%22v%22%3A%22prod%22%7D&ButtonText=Approve&From=whatsapp%3A%2B15551234567&MessageSid=SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&NumMedia=0&NumSegments=1&OriginalRepliedMessageSender=whatsapp%3A%2B15559876543&OriginalRepliedMessageSid=MMbbbbbbbbbbbbbbbbbbbbbbbbbbbbb&ProfileName=Sam&SmsMessageSid=SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&SmsSid=SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&SmsStatus=received&To=whatsapp%3A%2B15559876543&WaId=15551234567
```

## WhatsApp inbound without supported content

Captured WhatsApp sticker and contact shares from 2020 and 2021 have an empty `Body` and `NumMedia=0`. The parser returns `kind: "unsupported"` for this shape.

```
AccountSid=AC000000000000000000000000000&ApiVersion=2010-04-01&Body=&From=whatsapp%3A%2B15551234567&MessageSid=SMccccccccccccccccccccccccccccc&NumMedia=0&NumSegments=1&ProfileName=Sam&SmsMessageSid=SMccccccccccccccccccccccccccccc&SmsSid=SMccccccccccccccccccccccccccccc&SmsStatus=received&To=whatsapp%3A%2B15559876543&WaId=15551234567
```

## Status callback with MessageStatus and SmsStatus

```
AccountSid=AC000000000000000000000000000&ApiVersion=2010-04-01&From=%2B15559876543&MessageSid=SMddddddddddddddddddddddddddddd&MessageStatus=delivered&SmsSid=SMddddddddddddddddddddddddddddd&SmsStatus=delivered&To=%2B15551234567
```

## WhatsApp status callback with MessageStatus=read

```
AccountSid=AC000000000000000000000000000&ApiVersion=2010-04-01&ChannelInstallSid=XE00000000000000000000000000000&ChannelPrefix=whatsapp&ChannelToAddress=%2B15551234567&From=whatsapp%3A%2B15559876543&MessageSid=SMeeeeeeeeeeeeeeeeeeeeeeeeeeeee&MessageStatus=read&MessagingServiceSid=MG00000000000000000000000000000&SmsSid=SMeeeeeeeeeeeeeeeeeeeeeeeeeeeee&SmsStatus=read&To=whatsapp%3A%2B15551234567
```
