# Names in shared threads

When more than one person writes in a thread, each message starts with its sender's name, so the agent and everyone else can tell who asked for what. A thread only one person writes in stays unchanged.

By default, a message is named after the session that sent it. To choose the name yourself, run these on the host:

```sh
t3 names list                          # sessions and the name on their messages
t3 names rename <session-id> "Alex"    # set the name for one session
```

A name is one line of text. It applies to that session's messages from then on.
