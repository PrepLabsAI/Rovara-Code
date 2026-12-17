# frozen_string_literal: true

# Rovara: a JUnit XML report for Minitest, so a Ruby check has one result per test (the same file format pytest, Maven, Gradle and PHPUnit give Rovara's proof) instead of a summary line.
# Minitest finds `minitest/*_plugin.rb` on the load path (RUBYLIB), so nothing in the repository is changed and a repository that never sets ROVARA_JUNIT_FILE never loads a reporter. The path comes from Rovara's proof
# round alone, in its own report folder. A run that cannot write the report still ends as the tests ended (no exception leaves this file).

module Minitest
  class RovaraJunitReporter < AbstractReporter
    ILLEGAL = /[\x00-\x08\x0B\x0C\x0E-\x1F]/
    ESCAPES = { "&" => "&amp;", "<" => "&lt;", ">" => "&gt;", '"' => "&quot;", "'" => "&apos;" }.freeze

    def initialize(path)
      super()
      @path = path
      @results = []
    end

    def record(result)
      @results << result
    end

    def report
      File.write(@path, document)
    rescue StandardError
      nil
    end

    private

    def escape(text)
      text.to_s.encode("UTF-8", invalid: :replace, undef: :replace).gsub(ILLEGAL, "").gsub(/[&<>"']/) { |char| ESCAPES.fetch(char) }
    end

    # The test's own file, relative to the folder the run started in (the id every other report uses); a file outside it stays as it is.
    def file_of(result)
      file = result.source_location&.first
      return nil if file.nil?
      relative = file.start_with?("/") ? file.delete_prefix("#{Dir.pwd}/") : file
      relative.start_with?("/") || relative.start_with?("..") ? file : relative
    rescue StandardError
      nil
    end

    def outcome(result)
      failure = result.failure
      return "" if failure.nil?
      kind = failure.is_a?(Skip) ? "skipped" : failure.is_a?(UnexpectedError) ? "error" : "failure"
      return "<skipped/>" if kind == "skipped"
      %(<#{kind} message="#{escape(failure.message.to_s.lines.first.to_s.strip[0, 300])}">#{escape(failure.message.to_s[0, 4000])}</#{kind}>)
    end

    def document
      failures = @results.count { |result| result.failure && !result.failure.is_a?(Skip) && !result.failure.is_a?(UnexpectedError) }
      errors = @results.count { |result| result.failure.is_a?(UnexpectedError) }
      skipped = @results.count { |result| result.failure.is_a?(Skip) }
      time = @results.sum { |result| result.time.to_f }
      cases = @results.map do |result|
        file = file_of(result)
        line = result.source_location&.last
        attributes = %(classname="#{escape(result.klass)}" name="#{escape(result.name)}")
        attributes += %( file="#{escape(file)}") unless file.nil?
        attributes += %( line="#{line.to_i}") unless line.nil?
        %(    <testcase #{attributes} time="#{format('%.6f', result.time.to_f)}">#{outcome(result)}</testcase>)
      end
      <<~XML
        <?xml version="1.0" encoding="UTF-8"?>
        <testsuites>
          <testsuite name="minitest" tests="#{@results.size}" failures="#{failures}" errors="#{errors}" skipped="#{skipped}" time="#{format('%.6f', time)}">
        #{cases.join("\n")}
          </testsuite>
        </testsuites>
      XML
    end
  end

  def self.plugin_rovara_junit_init(_options)
    path = ENV["ROVARA_JUNIT_FILE"]
    reporter << RovaraJunitReporter.new(path) unless path.nil? || path.empty?
  end
end
