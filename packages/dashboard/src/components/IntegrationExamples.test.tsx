import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { IntegrationExamples } from './IntegrationExamples';

const routers = [{ id: 'r1', name: 'Prod' }] as never;

function renderIt(path = '/') {
  return render(<MemoryRouter initialEntries={[path]}><IntegrationExamples baseUrl="http://gw:3000/" routers={routers} /></MemoryRouter>);
}


describe('IntegrationExamples', () => {
  it('shows curl with endpoint, model and placeholder token by default', () => {
    renderIt();
    const pre = document.querySelector('pre')!;
    expect(pre.textContent).toContain('curl http://gw:3000/v1/chat/completions');
    expect(pre.textContent).toContain('routerly/ada');
    expect(pre.textContent).toContain('sk-rt-YOUR_TOKEN');
  });

  it('switches language and variant', () => {
    renderIt();
    fireEvent.click(screen.getByRole('tab', { name: 'Python' }));
    expect(document.querySelector('pre')!.textContent).toContain('from openai import OpenAI');
    fireEvent.click(screen.getByRole('tab', { name: 'Streaming' }));
    expect(document.querySelector('pre')!.textContent).toContain('stream=True');
  });

  it('?router preselects the router: name in the snippet, link to its tokens', () => {
    renderIt('/?router=r1&lang=go&variant=tools');
    expect(document.querySelector('pre')!.textContent).toContain('Router: Prod');
    expect(document.querySelector('pre')!.textContent).toContain('get_weather');
    expect(screen.getByRole('link').getAttribute('href')).toBe('/dashboard/routers/r1/token');
  });

  it('without router: link to the routers page', () => {
    renderIt();
    expect(screen.getByRole('link').getAttribute('href')).toBe('/dashboard/routers');
  });
});
