"""Situations a person can meet but a short run can't wait for: what the bridge would answer, and what the person must then be able to read.

Each entry: name, the screens that must tell it, the change to the bridge's real answer, and the facts that must stand on the screen.
The facts are planted values and the next command, never whole sentences, so a better wording passes and a missing fact fails."""
from datetime import datetime, timedelta, timezone

DAY=86400


def ago(seconds):return (datetime.now(timezone.utc)-timedelta(seconds=seconds)).isoformat(timespec="milliseconds").replace("+00:00","Z")


def merge(into,change):
    for k,v in change.items():
        if isinstance(v,dict) and isinstance(into.get(k),dict):merge(into[k],v)
        else:into[k]=v


STATUS=("status",);FULL=("status","--all");BOTH=(STATUS,FULL)


def worker(**facts):return {"by_worker":{"local":facts}}
def counts(**n):return {"counts":[{"status":k,"count":v} for k,v in n.items()]}
def unseen(**n):return {"owner_attention":{"unseen":{"counts":n,"total":sum(n.values()),"oldest_age_seconds":7200}}}


def of_the_bridge():
    message=lambda n:{"worker":"local","created_at":ago(3*DAY),"preview":f"planted message {n}"}
    waits={**worker(**counts(queued=3,finished=2)),"oldest_queue_age_ms":3*3600_000}
    place={"request_id":"planted-place-1","taken":"until its lease ends"}
    return [
     ("message-not-read",BOTH,{"unread_worker_messages":[message(1)]},["local","planted message 1","3 days"]),
     ("many-messages-not-read",(STATUS,),{"unread_worker_messages":[message(n) for n in range(1,8)]},["local","7 of your messages","3 days"]),
     ("many-messages-not-read",(FULL,),{"unread_worker_messages":[message(n) for n in range(1,8)]},["planted message 1","planted message 6","planted message 7"]),
     ("disk-almost-full",(FULL,),{"disk":{"free_bytes":12_300_000_000,"low_below_bytes":40_000_000_000}},["12.3 GB","40.0 GB"]),
     ("size-of-the-folder",(FULL,),{"folder_size":{"measured_at":ago(600),"total_bytes":7_700_000_000,"complete":True,"parts":[{"name":"backups","bytes":5_500_000_000}]}},["7.7 GB","backups","5.5 GB"]),
     ("paused",BOTH,{"paused":True,"pause_reason":"planted reason","paused_until":"2031-02-03T04:05:00.000Z"},["paused","planted reason","2031-02-03 04:05"," resume"]),
     ("backup-not-verified",BOTH,{"recovery_point":{"code":"recovery_point_unverified","enforced":True,"message":"planted backup is not verified"}},["backup"]),
     ("backup-verified-long-ago",(FULL,),{"recovery_point":{"state":"verified","verified_at":ago(20*DAY)}},["20 days"]),
     ("runner-stopped-with-jobs-waiting",(STATUS,),{**waits,**worker(**counts(queued=3,finished=2),wake_mode={"runner":"stopped"})},["3 jobs","local","not running","worker run local"]),
     ("command-failed-and-runner-stopped",(STATUS,),{**worker(**counts(queued=1),wake_mode={"runner":"stopped"}),**unseen(failed_commands=1)},["1 job","failed","inbox --all","worker run local"]),
     ("jobs-wait-and-nobody-comes",(STATUS,),{**waits,**worker(**counts(queued=3),last_call_at=ago(2*3600))},["3 jobs","local","3 h","connect list"]),
     ("age-of-the-oldest-waiting-job",BOTH,waits,["3 h"]),
     ("worker-went-silent",(STATUS,),worker(stopped_asking=True),["local","stopped"]),
     ("worker-gets-no-jobs",(STATUS,),worker(**counts(finished=2),last_list_pending_at=ago(60),stall={"last_claim_at":ago(4*DAY)}),["local","4 days"]),
     ("worker-cannot-run-commands",BOTH,worker(cannot_run_commands={"at":"2031-02-03T04:05:00.000Z","reason":"planted shell fault"}),["local","04:05","planted shell fault"]),
     ("worker-never-connected",(STATUS,),worker(last_call_at=None),["no worker has connected","connect start --worker local"]),
     ("questions",BOTH,unseen(open_questions=2),["2 question","inbox"]),
     ("blocked-worker",BOTH,unseen(blocked_notes=3),["3 ","blocked","inbox"]),
     ("refused-note",BOTH,unseen(refused_notes=4),["4 refused note","inbox"]),
     ("jobs-on-hold",BOTH,unseen(held=5),["5 job","on hold","inbox"]),
     ("alerts-not-sent",BOTH,unseen(unresolved_alerts=6),["6 alert","inbox"]),
     ("steps-not-started",BOTH,unseen(parked_effects=7),["7 automatic step","inbox"]),
     ("unread-results",BOTH,{"waiting_for_person":{"count":8,"items":[],"unread_results":{"count":8,"oldest_at":ago(6*DAY),"more_than_yesterday":3}}},["8 finished results not read","6 days","3 more than yesterday"]),
     ("message-to-a-stopped-agent",BOTH,{"held_wakes":9},["9 message","not sent","inbox"]),
     ("only-you-may-decide",BOTH,{"waiting_for_person":{"count":1,"items":[{"request_id":"planted-job-0001","question_id":"q1","only_a_person":True,"since":ago(DAY)}]}},["planted-job-0001","only you","questions"]),
     ("results-that-no-agent-took",BOTH,{"waiting_for_person":{"count":11,"items":[{"request_id":f"planted-job-{n:04d}","outcome":"completed","since":ago(DAY)} for n in range(11)],"unread_results":{"count":11,"oldest_at":ago(DAY),"more_than_yesterday":None}}},["11 finished results"]),
     ("cancelled-job-keeps-its-place",BOTH,{"lease_recovery":{"by_worker":{"local":{"cancelled_places":[place]}}}},["1 place","cancelled","local"]),
     ("old-plugin",BOTH,{"requester_plugins":{"claude_code":{"state":None,"installed_version":"0.1.2","marketplace_version":None,"matches_bridge":False,"installed_older_than_bridge":True}}},["0.1.2","Claude Code"]),
     ("old-results-without-a-reader",(FULL,),{"unread_without_reader":673},["673 old results"]),
    ]


def of_a_job(id):
    get=("get",id)
    ask={"question_id":"question-0001","since":ago(60),"message":"planted question","human_only":False}
    return [
     ("draft-pull-request",{"published_draft":{"url":"https://github.com/dalan-demo/hello/pull/41"}},["https://github.com/dalan-demo/hello/pull/41"]),
     ("corrected-by-another-job",{"revised_by":{"request_id":"planted-correction-1"}},["planted-correction-1"]),
     ("moved-to-another-worker",{"moved_notice":"planted move"},["planted move"]),
     ("word-from-dalan",{"dalan_notice":"planted word"},["planted word"]),
     ("two-attempts",{"runs":[{"worker":"first-one","words":"planted end"},{"worker":"second-one","words":"finished"}]},["2 attempts","first-one","planted end","second-one"]),
     ("question-waits",{"status":"claimed","report":None,"waiting_on_answers":[ask]},["planted question",f"answer {id} question-0001"]),
     ("worker-is-blocked",{"status":"claimed","report":None,"progress":[{"note":"BLOCKED: planted obstacle"}]},["planted obstacle",f"note {id}"]),
     ("still-waiting",{"status":"queued","report":None,"use_states":None},["queued",f"wait {id}"]),
     ("message-about-it-got-lost",{"result_delivery":{"delivery":"unknown","uncertain_reason":"planted loss"}},["planted loss","inbox"]),
     ("not-completed",{"report":{"outcome":"blocked"}},["blocked"]),
     ("other-files",{"artifact_ids":["a1","a2","a3"],"artifacts":None},["3 artifacts"]),
     ("checks-failed",{"report":{"delegated_result":{"verification":{"state":"failed","evidence":"attested_exit","checks":[{"check_id":"planted-check","state":"failed","evidence":"attested_exit"}]}}},"test_summary":None},["failed","planted-check"]),
    ],get


def of_the_inbox(id):
    """What `inbox` must tell: changes to the state of one job, or to the page of events."""
    ask={"question_id":"question-0001","since":ago(60),"message":"planted question","human_only":False}
    parked=[{"requestId":id,"state":"parked","reason":"planted_reason","kind":"notice"}]
    return [
     ("steps-that-were-not-sent",{"page":{"parked_effects":parked,"parked_total":6}},[id,"planted_reason","5 more"]),
     ("item-that-cannot-be-shown",{"page":{"gaps":[{"requestId":"planted-gap-0001","reason":"planted_gap","standing":True}],"parked_total":1}},["planted-gap-0001","planted_gap"]),
     ("result-held-back",{"page":{"held":[{"request_id":"planted-held-001","reason":"planted_hold"}]}},["planted-held-001","planted_hold"]),
     ("question",{"state":{"status":"claimed","inbox":{"finished_at":None,"outcome":None,"waiting_on_answer":ask,"waiting_on_answers":[ask]}}},[id,"planted question","answer"]),
     ("cancelled-by-another",{"state":{"status":"cancelled","inbox":{"finished_at":None,"outcome":None,"cancelled_at":ago(60),"cancelled_reason":"planted end"}}},[id,"cancelled","planted end"]),
     ("only-a-part",{"state":{"inbox":{"completion":{"tests":"none","partial":"planted half"}}}},[id,"planted half"]),
    ]
