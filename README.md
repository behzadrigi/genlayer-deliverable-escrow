# Deliverable Escrow

A GenLayer dapp for deliverable based escrow. A client locks funds, the worker submits a link to the finished work, and GenLayer validators read the page and compare it with the agreed spec. They must agree on one outcome: accepted, rejected or a partial payout of 25, 50 or 75 percent. If nobody asks for an evaluation, both sides can settle by proposing the same outcome.

- Network: GenLayer Studio
- Contract: contracts/deliverable_escrow.py
- Contract address is set with the VITE_CONTRACT_ADDRESS environment variable

## Run locally
npm install
npm run dev
