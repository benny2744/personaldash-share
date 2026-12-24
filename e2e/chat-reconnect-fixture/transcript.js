import React from 'react';

export default function Transcript({ messages, tools, title, opening }) {
  return <div><div data-layout="chat-session-header">{title || 'Hermes Chat'}</div>{!messages.length && opening ? 'Opening chat…' : null}{messages.map((message, index) => <div key={index}>{message.content}</div>)}
    {tools.map((tool, index) => <div key={index}>{tool.tool_id}:{tool.turn_id}</div>)}</div>;
}
