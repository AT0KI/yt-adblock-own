# Origin and credits

* `youtube.own.js` is original code written for this repository. No code was copied
  from other projects.
* It relies on facts about YouTube's response format (protobuf field numbers,
  which fields carry ads, the idea of recognising ad payloads by their size and the
  "pagead" marker). These were worked out publicly by others, in particular by
  Maasea (`Maasea/sgmodule`) and, for the Shadowrocket adaptation, by `hmxxgit`
  (`hmxxgit/shadowrocket-youtube-adblock`). This project re-implements the same
  approach independently and was compared against the behaviour of the Shadowrocket adaptation on synthetic data.
* The `[Rule]`, `[URL Rewrite]` and `[MITM]` blocks of the `.module` file follow the
  same blocking rules those projects use. They are configuration, not code.
* Use of this software may break YouTube's terms of service. Use at your own risk.
* The diagnostic build in `diagnostics/` contains the same rules plus troubleshooting output; the same credits apply.
