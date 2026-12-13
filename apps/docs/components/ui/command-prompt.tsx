"use client";

import {
  Children,
  type ComponentPropsWithoutRef,
  createContext,
  isValidElement,
  type JSX,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { IconCheck } from "@vercel/geistdocs/assets/icons/icon-check";
import { IconCopy } from "@vercel/geistdocs/assets/icons/icon-copy";
import { cn } from "@/lib/utils";

type CommandPromptContextValue = {
  value: string;
  setValue: (value: string) => void;
  copied: boolean;
  copyActiveValue: () => void;
  activeCopyValue: string;
  setActiveCopyValue: (value: string) => void;
};

const CommandPromptContext = createContext<CommandPromptContextValue | null>(
  null
);

function useCommandPromptContext(component: string) {
  const context = useContext(CommandPromptContext);

  if (!context) {
    throw new Error(`${component} must be used within CommandPrompt.Root`);
  }

  return context;
}

type CommandPromptRootProps = Omit<
  ComponentPropsWithoutRef<"div">,
  "onChange"
> & {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
};

export function CommandPromptRoot({
  value: valueProp,
  defaultValue,
  onValueChange,
  className,
  children,
  ...props
}: CommandPromptRootProps): JSX.Element {
  const [uncontrolledValue, setUncontrolledValue] = useState(
    defaultValue ?? ""
  );
  const [copied, setCopied] = useState(false);
  const [activeCopyValue, setActiveCopyValue] = useState("");
  const timeoutRef = useRef<ReturnType<typeof setTimeout>>(null);
  const value = valueProp ?? uncontrolledValue;

  useEffect(() => {
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    };
  }, []);

  function resetCopiedState() {
    setCopied(false);
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
  }

  function setValue(nextValue: string) {
    if (valueProp === undefined) {
      setUncontrolledValue(nextValue);
    }

    resetCopiedState();
    onValueChange?.(nextValue);
  }

  function copyActiveValue() {
    if (!activeCopyValue) return;

    void navigator.clipboard.writeText(activeCopyValue);
    setCopied(true);
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    timeoutRef.current = setTimeout(() => setCopied(false), 1000);
  }

  return (
    <CommandPromptContext.Provider
      value={{
        value,
        setValue,
        copied,
        copyActiveValue,
        activeCopyValue,
        setActiveCopyValue,
      }}
    >
      <div
        className={cn("w-full flex items-center flex-col gap-2", className)}
        {...props}
      >
        {children}
      </div>
    </CommandPromptContext.Provider>
  );
}

export function CommandPromptList({
  className,
  ...props
}: ComponentPropsWithoutRef<"div">): JSX.Element {
  return <div className={cn("flex items-center", className)} {...props} />;
}

type CommandPromptTriggerProps = ComponentPropsWithoutRef<"button"> & {
  value: string;
};

export function CommandPromptTrigger({
  value,
  className,
  onClick,
  children,
  ...props
}: CommandPromptTriggerProps): JSX.Element {
  const context = useCommandPromptContext("CommandPrompt.Trigger");
  const active = context.value === value;

  return (
    <button
      aria-pressed={active}
      className={cn(
        "cursor-pointer text-gray-900 hover:text-gray-1000 px-3 py-2",
        "text-label-13! font-medium! touch-manipulation border-none bg-transparent rounded-sm",
        "outline outline-2 outline-offset-2 outline-transparent focus-visible:outline-[var(--ds-focus-color)]",
        "text-gray-900 data-[active]:text-gray-1000 data-[active]:font-medium",
        "flex gap-1.5 items-center whitespace-nowrap",
        className
      )}
      data-active={active ? "" : undefined}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented) return;
        context.setValue(value);
      }}
      type="button"
      {...props}
    >
      {children}
    </button>
  );
}

export function CommandPromptTriggerDivider({
  className,
  ...props
}: ComponentPropsWithoutRef<"div">): JSX.Element {
  return (
    <div
      aria-hidden
      className={cn("w-px h-3 bg-gray-400", className)}
      {...props}
    />
  );
}

export function CommandPromptSurface({
  className,
  onClick,
  children,
}: {
  className?: string;
  children: ReactNode;
  onClick?: ComponentPropsWithoutRef<"div">["onClick"];
}): JSX.Element {
  const context = useCommandPromptContext("CommandPrompt.Surface");

  return (
    <div
      className={cn(
        "relative flex items-center group gap-1 material-small transition-colors pl-5 py-2 pr-3 max-w-[calc(100vw-48px)] rounded-full",
        className
      )}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented) return;
        if (window.getSelection()?.toString()) return;
        context.copyActiveValue();
      }}
    >
      {children}
    </div>
  );
}

export function CommandPromptPrefix({
  className,
  ...props
}: ComponentPropsWithoutRef<"span">): JSX.Element {
  return (
    <span
      className={cn("block text-label-16-mono! text-gray-500 pr-1", className)}
      {...props}
    />
  );
}

type CommandPromptContentProps = {
  value: string;
  copyValue?: string;
  className?: string;
  children: ReactNode;
};

export function CommandPromptViewport({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}): JSX.Element {
  const { value, setActiveCopyValue } = useCommandPromptContext(
    "CommandPrompt.Viewport"
  );
  const viewportRef = useRef<HTMLSpanElement>(null);
  const contentRef = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState<number>();
  const [isOverflowing, setIsOverflowing] = useState(false);
  const items = Children.toArray(children)
    .filter((child): child is React.ReactElement<CommandPromptContentProps> =>
      isValidElement<CommandPromptContentProps>(child)
    )
    .map((child) => child.props);
  const activeItem = items.find((item) => item.value === value);
  const command = activeItem?.children ?? null;
  const fallbackCopyValue =
    typeof command === "string" || typeof command === "number"
      ? String(command)
      : Children.toArray(command)
          .filter(
            (child): child is string | number =>
              typeof child === "string" || typeof child === "number"
          )
          .join("");
  const copyValue = activeItem?.copyValue ?? fallbackCopyValue;

  useLayoutEffect(() => {
    setActiveCopyValue(copyValue);
  }, [copyValue, setActiveCopyValue]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;

    // The font can load after hydration, and the pill can shrink on narrow screens.
    const measure = () => {
      setWidth(content.getBoundingClientRect().width);
      setIsOverflowing(viewport.scrollWidth > viewport.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [copyValue]);

  return (
    <span
      className={cn(
        "relative block min-w-0 overflow-hidden text-label-14-mono! text-gray-1000 motion-safe:transition-[width] motion-safe:duration-300",
        className
      )}
      style={{ width }}
    >
      <span
        className="block overflow-x-auto whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        key={copyValue}
        ref={viewportRef}
      >
        <span
          className={cn(
            "inline-block w-max py-2 motion-safe:animate-in motion-safe:fade-in motion-safe:duration-150",
            activeItem?.className
          )}
          ref={contentRef}
        >
          {command}
        </span>
      </span>
      {isOverflowing && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-0 right-0 w-4 bg-gradient-to-r from-transparent to-background-100"
        />
      )}
    </span>
  );
}

export function CommandPromptContent(
  _props: CommandPromptContentProps
): JSX.Element | null {
  return null;
}

export function CommandPromptCopy({
  className,
  onClick,
  ...props
}: ComponentPropsWithoutRef<"button">): JSX.Element {
  const context = useCommandPromptContext("CommandPrompt.Copy");

  return (
    <button
      aria-label={context.copied ? "Copied" : "Copy command"}
      className={cn(
        "text-gray-1000 rounded-full border-none bg-transparent shrink-0 cursor-pointer relative size-8 flex items-center justify-center translate-x-0.5",
        "group-hover:bg-gray-alpha-100 hover:!bg-gray-alpha-200 transition-colors touch-manipulation",
        "outline-2 outline-offset-2 outline-transparent focus-visible:outline-[var(--ds-focus-color)]",
        className
      )}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented) return;
        event.stopPropagation();
        context.copyActiveValue();
      }}
      type="button"
      {...props}
    >
      <span
        className="flex items-center justify-center motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-50 motion-safe:duration-200"
        key={context.copied ? "check" : "copy"}
      >
        {context.copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
      </span>
    </button>
  );
}
