# OnboardAI user manual

OnboardAI answers employees' HR questions using only documents an HR
administrator has approved and uploaded. Every answer shows where it came
from, and when the documents don't cover a question, it says so instead of
guessing.

There are two kinds of user:

| Role | Can use | Can do |
| --- | --- | --- |
| **Employee** | Chat | Ask questions, read the sources, send unanswered questions to HR |
| **HR administrator** | Documents, Chat | Upload and delete the documents the assistant answers from, and ask questions too |

If OnboardAI isn't running yet, see the [installation guide](INSTALL.md).
Open it at <http://localhost:5173>.

## Signing in and out

1. Enter your email address and password, then press **Sign in**.
2. You land on **Chat**. HR administrators also have **Documents** (and
   **HR Inbox**, not built yet) in the left-hand menu.

Your name and role appear at the bottom of the menu, with a **Sign out**
button (the arrow icon) next to them.

After 10 failed attempts in 15 minutes, sign-in is paused for that email
address and the page asks you to wait and try again later.

Your session lasts up to 12 hours. It survives refreshing the page, but
closing the browser tab signs you out. When the session expires, your next
action takes you back to the sign-in page.

**Demo accounts** (on a local install, with the passwords from the
installation guide):

| Who | Email | Role |
| --- | --- | --- |
| Alex Rivera | `employee@onboardai.example` | Employee |
| Jordan Blake | `hr@onboardai.example` | HR administrator |

---

## For employees

### Asking a question

1. Go to **Chat**.
2. Type your question the way you'd ask a person, for example "How much
   paid time off do I get?"
3. Press **Enter** to send. **Shift+Enter** starts a new line instead.

Questions can be up to 2,000 characters. While an answer is on its way, the
box waits; you can ask the next question once it arrives.

### Reading an answer

The answer appears under your question, with one or more **source chips**
underneath. Each chip names the document and section the answer came
from, so you can check it in the handbook yourself.

Answers come only from the uploaded documents. If a policy isn't in them,
OnboardAI won't make one up.

### When it can't answer

If the documents don't cover your question, you'll see a **No answer
found** label and a short message pointing you to HR, instead of an answer.
This also happens if the AI takes too long (more than 20 seconds) or
returns something unusable. In every case you get the same honest message
rather than an error or a guess.

Under that message is a **Send to HR** button:

1. Press **Send to HR**.
2. The button changes to **Sent to HR**, confirming your question was
   saved for HR.

Pressing it twice doesn't send the question twice. HR sees exactly the
question you asked, because it's taken from your saved chat, not retyped.

### Good questions to try with the sample handbook

- How much paid time off do I get?
- When do I get paid?
- How do I report a security incident?
- What happens during my first week?

And one it should refuse: "What is the capital of Mongolia?"

---

## For HR administrators

### Uploading a document

1. Go to **Documents**.
2. Drag a PDF or TXT file onto the upload box, or click it to choose one.
3. Press **Upload**.

The page shows the upload's progress, then **Reading** followed by the file
name while the server extracts the text, splits it into sections by its headings, and
indexes each section for search. When it finishes you'll see **Document
saved** with the file's name, size and type. From that moment, employees'
questions can be answered from it.

A file is refused, with the reason shown, if it is:

- not a PDF or TXT file (including a file named `.pdf` that isn't one),
- empty,
- larger than 10 MB, or
- without readable text, such as a scanned image saved as a PDF.

If the server itself failed (rather than the file being unusable), a **Try
again** button sends the same file again.

### Seeing what's uploaded

Below the upload box, **Uploaded documents** lists every document, newest
first, with its type, size and upload time. A new upload appears at the top
of the list as soon as it finishes.

### Deleting a document

Delete a document when a policy is withdrawn or replaced.

1. In **Uploaded documents**, press **Delete** on its row.
2. The row asks **Delete permanently?** Press **Delete** again to confirm,
   or **Cancel**.

Deleting removes the document completely: the stored file, its sections,
and its entries in the search index. The assistant stops citing it
immediately. A message below the list confirms which document was deleted.

If the delete fails, the row shows why and offers **Try again**. If the
search index couldn't be reached, nothing was deleted, so the document is
never left half-removed.

To replace a document with a new version, upload the new one and delete the
old one.

### Asking questions yourself

HR administrators can use **Chat** too, exactly as employees do, which is a
quick way to check how the assistant answers from the documents you've
uploaded.

---

## Known limitations

These are recorded in [TECHNICAL-DEBT.md](../TECHNICAL-DEBT.md) with the
reasons and planned fixes.

- **HR can't read escalations in the app yet.** Questions sent with **Send
  to HR** are saved, but the **HR Inbox** page shows "not available yet",
  and replies can't be sent back to the employee.
- **Thumbs up and thumbs down aren't available yet.** The feedback endpoint
  isn't built.
- **Refreshing the Chat page clears the conversation** ([TD-33](../TECHNICAL-DEBT.md#td-33--a-refresh-loses-the-conversation)).
  You stay signed in, but earlier questions and answers disappear from the
  page.
- **Source chips can't be opened yet** ([TD-17](../TECHNICAL-DEBT.md#td-17--citationchip-is-a-button-that-does-nothing-yet)).
  They name the document and section, but clicking one doesn't open the
  section.
- **An upload can't be cancelled once started** ([TD-26](../TECHNICAL-DEBT.md#td-26--an-upload-cannot-be-cancelled)).
- **With the free stand-ins, answers are visibly wrong.** If the system was
  set up with `EMBEDDING_PROVIDER=mock` or `LLM_PROVIDER=mock`, search
  matches words rather than meaning, and answers begin "This answer came
  from the Mock LLM". See the
  [installation guide](INSTALL.md#2-get-the-code-and-create-your-settings-file).
