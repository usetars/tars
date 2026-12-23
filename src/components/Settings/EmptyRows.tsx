/** What a list says while it holds nothing (15.189, 15.191 of design/b/settings.pen): one line, over the place its rows take. */
export const EmptyRows = ({ children }: { children: string }) => (
  <div data-settings-empty>
    <p className="text-[17px] font-semibold leading-[1.45] text-foreground">{children}</p>
    <div aria-hidden>
      {['opacity-60', 'opacity-45', 'opacity-30'].map(fade => (
        <div key={fade} className={`h-[58px] px-3 flex items-center gap-3.5 border-b border-border ${fade}`}>
          <span className="w-4 h-4 shrink-0 bg-secondary" />
          <span className="w-[180px] h-2.5 bg-secondary" />
          <span className="flex-1" />
          <span className="w-20 h-2.5 shrink-0 bg-secondary" />
        </div>
      ))}
    </div>
  </div>
);
