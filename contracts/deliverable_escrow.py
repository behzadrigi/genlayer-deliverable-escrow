# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

import json

from genlayer import *

from dataclasses import dataclass

BUCKETS = (25, 50, 75)


@allow_storage
@dataclass
class Agreement:
    client: Address
    worker: Address
    amount: u256
    spec: str
    deliverable_url: str
    status: str  # PENDING, SUBMITTED, ACCEPTED, REJECTED, PARTIAL, CANCELLED
    partial_percent: u256
    settled: bool
    client_proposal: str  # "" or "DECISION:percent"
    worker_proposal: str


def _normalize(decision: str, percent: int):
    """Map any verdict to a discrete (decision, percent) pair validators can compare."""
    decision = decision.strip().upper()
    assert decision in ("ACCEPTED", "REJECTED", "PARTIAL"), "invalid decision"
    if decision == "ACCEPTED":
        return "ACCEPTED", 100
    if decision == "REJECTED":
        return "REJECTED", 0
    snapped = min(BUCKETS, key=lambda b: abs(b - percent))
    return "PARTIAL", snapped


class DeliverableEscrow(gl.Contract):
    agreements: TreeMap[u256, Agreement]
    next_id: u256

    def __init__(self):
        self.next_id = u256(0)

    # ================= WRITE METHODS =================

    @gl.public.write.payable
    def create_agreement(self, worker: str, spec: str) -> u256:
        worker_address = Address(worker)
        amount = gl.message.value
        assert amount > 0, "Amount must be greater than zero"
        assert spec.strip() != "", "Spec cannot be empty"
        assert worker_address != gl.message.sender_address, "Worker must differ from client"

        agreement_id = self.next_id
        self.next_id += u256(1)

        self.agreements[agreement_id] = Agreement(
            client=gl.message.sender_address,
            worker=worker_address,
            amount=u256(amount),
            spec=spec,
            deliverable_url="",
            status="PENDING",
            partial_percent=u256(0),
            settled=False,
            client_proposal="",
            worker_proposal="",
        )
        return agreement_id

    @gl.public.write
    def cancel_agreement(self, agreement_id: u256):
        assert agreement_id in self.agreements, "agreement not found"
        agreement = self.agreements[agreement_id]
        assert gl.message.sender_address == agreement.client, "Only the client can cancel"
        assert agreement.status == "PENDING", "Can only cancel before a deliverable is submitted"
        assert not agreement.settled, "Already settled"

        agreement.status = "CANCELLED"
        agreement.settled = True
        self.agreements[agreement_id] = agreement
        gl.get_contract_at(agreement.client).emit(value=agreement.amount).__receive__()

    @gl.public.write
    def submit_deliverable(self, agreement_id: u256, url: str):
        assert agreement_id in self.agreements, "agreement not found"
        agreement = self.agreements[agreement_id]
        assert gl.message.sender_address == agreement.worker, "Only the worker can submit"
        assert agreement.status == "PENDING", "Agreement is not in a submittable state"
        u = url.strip()
        assert u.startswith("http://") or u.startswith("https://"), "URL must start with http(s)://"
        assert len(u) <= 500, "URL too long"

        agreement.deliverable_url = u
        agreement.status = "SUBMITTED"
        self.agreements[agreement_id] = agreement

    @gl.public.write
    def evaluate_deliverable(self, agreement_id: u256):
        assert agreement_id in self.agreements, "agreement not found"
        agreement = self.agreements[agreement_id]
        assert agreement.status == "SUBMITTED", "Deliverable not submitted or already evaluated"
        sender = gl.message.sender_address
        assert sender == agreement.client or sender == agreement.worker, "Only a party can evaluate"

        spec = agreement.spec
        url = agreement.deliverable_url

        def leader_fn():
            page = gl.nondet.web.render(url, mode="text")
            page = page[:6000]
            prompt = f"""
You are an impartial evaluator comparing delivered work against an agreed specification.

Specification:
{spec}

Content found at the delivery link ({url}):
{page}

Reply with ONLY a JSON object in exactly this format:
{{"decision": "ACCEPTED" or "REJECTED" or "PARTIAL", "percent": <integer 0-100>}}

Rules:
- ACCEPTED: the content fully satisfies the spec.
- REJECTED: the content does not meaningfully satisfy the spec, or is empty or unrelated.
- PARTIAL: the content satisfies part of the spec. percent is your honest estimate of how much was fulfilled.
"""
            raw = gl.nondet.exec_prompt(prompt)
            start = raw.find("{")
            end = raw.rfind("}")
            data = json.loads(raw[start : end + 1])
            decision, percent = _normalize(str(data.get("decision", "")), int(data.get("percent", 0)))
            return {"decision": decision, "percent": percent}

        def validator_fn(leader_result) -> bool:
            if not isinstance(leader_result, gl.vm.Return):
                return False
            mine = leader_fn()
            # BOTH the decision and the discrete percent bucket must match
            return (
                mine["decision"] == leader_result.calldata["decision"]
                and mine["percent"] == leader_result.calldata["percent"]
            )

        result = gl.vm.run_nondet_unsafe(leader_fn, validator_fn)

        agreement.status = result["decision"]
        agreement.partial_percent = u256(result["percent"])
        self.agreements[agreement_id] = agreement

    @gl.public.write
    def propose_resolution(self, agreement_id: u256, decision: str, percent: u256):
        """Recovery path: if evaluation never happens, both parties can settle by
        independently proposing the same decision and percent."""
        assert agreement_id in self.agreements, "agreement not found"
        agreement = self.agreements[agreement_id]
        assert agreement.status == "SUBMITTED", "Only available after submission, before evaluation"
        d, p = _normalize(decision, int(percent))
        proposal = f"{d}:{p}"

        sender = gl.message.sender_address
        if sender == agreement.client:
            agreement.client_proposal = proposal
        elif sender == agreement.worker:
            agreement.worker_proposal = proposal
        else:
            assert False, "Only a party can propose"

        if agreement.client_proposal != "" and agreement.client_proposal == agreement.worker_proposal:
            agreement.status = d
            agreement.partial_percent = u256(p)

        self.agreements[agreement_id] = agreement

    @gl.public.write
    def release_funds(self, agreement_id: u256):
        assert agreement_id in self.agreements, "agreement not found"
        agreement = self.agreements[agreement_id]
        assert agreement.status in ("ACCEPTED", "REJECTED", "PARTIAL"), "Not decided yet"
        assert not agreement.settled, "Funds already released"

        # mark settled BEFORE sending funds
        agreement.settled = True
        self.agreements[agreement_id] = agreement

        if agreement.status == "ACCEPTED":
            gl.get_contract_at(agreement.worker).emit(value=agreement.amount).__receive__()
        elif agreement.status == "REJECTED":
            gl.get_contract_at(agreement.client).emit(value=agreement.amount).__receive__()
        else:
            worker_share = (agreement.amount * agreement.partial_percent) // u256(100)
            client_share = agreement.amount - worker_share
            if worker_share > 0:
                gl.get_contract_at(agreement.worker).emit(value=worker_share).__receive__()
            if client_share > 0:
                gl.get_contract_at(agreement.client).emit(value=client_share).__receive__()

    # ================= VIEW METHODS =================

    @gl.public.view
    def get_agreement(self, agreement_id: u256) -> str:
        if agreement_id not in self.agreements:
            return "NOT_FOUND"
        a = self.agreements[agreement_id]
        return json.dumps(
            {
                "id": int(agreement_id),
                "client": a.client.as_hex,
                "worker": a.worker.as_hex,
                "amount": int(a.amount),
                "spec": a.spec,
                "deliverable_url": a.deliverable_url,
                "status": a.status,
                "partial_percent": int(a.partial_percent),
                "settled": a.settled,
                "client_proposal": a.client_proposal,
                "worker_proposal": a.worker_proposal,
            }
        )

    @gl.public.view
    def get_agreement_count(self) -> int:
        return int(self.next_id)
